"""API RAW0.2 → adaptador original → eventos A1 → coordinador B0.5.

Sólo obtiene eventos originales. La cobertura analítica permanece no acreditada.
Las credenciales provienen del entorno y nunca se escriben en la salida.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import sys
from tempfile import NamedTemporaryFile
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
if __package__:
    from .adaptador_general import normalize_general
    from .publicar_lote import PublicationError, publish_outputs
else:
    from adaptador_general import normalize_general
    from publicar_lote import PublicationError, publish_outputs

MAX_REPLY = 10 * 1024 * 1024
# Cada página del piloto puede requerir dos aperturas y cuatro comandos SQL.
DEFAULT_HTTP_TIMEOUT = 600
SQL_STAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$")
PARTITION = re.compile(r"^p_recepcion(\d{4})(\d{2})$")
TOP_KEYS = {"contract_id", "contract_version", "source", "synthetic", "extraction_id",
            "partition_policy", "sql_clock", "window", "partitions", "rows", "page",
            "extraction_complete", "analytical_coverage_complete", "consistency", "late_events_policy", "time_field"}
ROW_KEYS = {"partition", "rec_iid", "rec_iidcuenta", "rec_czona", "rec_calarma",
            "rec_tfechahora", "rec_tFechaRecepcion"}


def exact(value, keys):
    if not isinstance(value, dict) or set(value) != set(keys):
        raise ValueError("Estructura del contrato RAW incompatible")


def text(value, maximum=128):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise ValueError("Texto RAW inválido")
    return value


def parse_sql_stamp(value):
    if not isinstance(value, str) or not SQL_STAMP.fullmatch(value):
        raise ValueError("La marca SQL requiere ISO sin zona y hasta seis decimales")
    seconds, dot, fraction = value.partition(".")
    return datetime.fromisoformat(seconds + (dot + fraction.ljust(6, "0") if dot else ""))


def sql_stamp(value):
    return parse_sql_stamp(value).isoformat(timespec="microseconds")


def normalize_utc(stamp, offset_minutes):
    if type(offset_minutes) is not int or not -840 <= offset_minutes <= 840:
        raise ValueError("Desfase SQL inválido")
    return parse_sql_stamp(stamp).replace(tzinfo=timezone(timedelta(minutes=offset_minutes))).astimezone(timezone.utc)


def _json_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result or key in {"__proto__", "prototype", "constructor"}:
            raise ValueError("Clave JSON repetida o no admitida")
        result[key] = value
    return result


def _nonfinite(value):
    raise ValueError("JSON requiere números finitos")


def decode_json(data):
    if len(data) > MAX_REPLY:
        raise ValueError("Respuesta supera 10 MiB")
    return json.loads(data.decode("utf-8-sig", errors="strict"), object_pairs_hook=_json_pairs,
                      parse_constant=_nonfinite)


@dataclass(frozen=True)
class ExtractionRequest:
    desde_sql: str
    hasta_sql: str
    page_size: int = 1000
    source: str = "PROTEGE_SQL"
    max_pages: int = 1000
    max_rows: int = 100000
    time_field: str = "rec_tfechahora"

    def __post_init__(self):
        if parse_sql_stamp(self.desde_sql) >= parse_sql_stamp(self.hasta_sql):
            raise ValueError("Intervalo de extracción invertido")
        if type(self.page_size) is not int or not 1 <= self.page_size <= 5000:
            raise ValueError("page_size fuera de rango")
        if type(self.max_pages) is not int or self.max_pages < 1 or type(self.max_rows) is not int or self.max_rows < 1:
            raise ValueError("Límites de extracción inválidos")
        text(self.source)
        if self.time_field not in {"rec_tfechahora", "rec_tFechaRecepcion"}:
            raise ValueError("Campo temporal no admitido")


def _identity_number(value):
    if not isinstance(value, str) or not re.fullmatch(r"(?:0|[1-9][0-9]*)", value):
        raise ValueError("Identificador original requiere texto entero canónico")
    number = int(value)
    if not 0 <= number < 2**63:
        raise ValueError("Identificador fuera del intercambio entero Int64")
    return number


def validate_page(page, request):
    exact(page, TOP_KEYS)
    if page["contract_id"] != "PROTEGE.SQL.RAW" or page["contract_version"] not in {"0.2.0", "0.2.1"}:
        raise ValueError("Versión de API RAW no admitida")
    if page["source"] != request.source or type(page["synthetic"]) is not bool:
        raise ValueError("Procedencia RAW incoherente")
    text(page["extraction_id"], 112)
    if page["time_field"] != request.time_field:
        raise ValueError("La API cambió el campo temporal solicitado")
    policy = page["partition_policy"]
    if policy not in {"MONTHLY_ONLY", "GENERAL_ONLY", "VERIFIED_DISJOINT_INTERVALS"} or not isinstance(page["sql_clock"], dict) or page["sql_clock"].get("kind") != "UNSPECIFIED_SQL":
        raise ValueError("Política de origen o reloj incompatible")
    if policy != "MONTHLY_ONLY" and page["contract_version"] != "0.2.1":
        raise ValueError("La fuente general requiere la extensión RAW 0.2.1")
    exact(page["sql_clock"], {"kind", "normalization_offset_minutes", "evidence", "time_basis"})
    clock = page["sql_clock"]
    normalize_utc(request.hasta_sql, clock["normalization_offset_minutes"])
    text(clock["evidence"], 4096)
    if clock["time_basis"] != "MARCA_NO_VERIFICADA":
        raise ValueError("La API no acredita semántica temporal verificada")
    exact(page["window"], {"from_sql", "until_sql", "start_included", "end_included"})
    window = page["window"]
    if (parse_sql_stamp(window["from_sql"]) != parse_sql_stamp(request.desde_sql)
            or parse_sql_stamp(window["until_sql"]) != parse_sql_stamp(request.hasta_sql)
            or window["start_included"] is not True or window["end_included"] is not False):
        raise ValueError("La respuesta cambió la ventana solicitada")
    partitions = page["partitions"]
    if not isinstance(partitions, list) or len(partitions) != len(set(partitions)) or not partitions:
        raise ValueError("Particiones requeridas inválidas")
    for partition in partitions:
        if partition == "p_recepcion" and policy != "MONTHLY_ONLY":
            continue
        match = PARTITION.fullmatch(partition) if isinstance(partition, str) else None
        if not match or not 1 <= int(match[1]) <= 9999 or not 1 <= int(match[2]) <= 12:
            raise ValueError("Sólo se aceptan particiones mensuales explícitas")
    if (policy == "GENERAL_ONLY" and partitions != ["p_recepcion"] or
            policy == "VERIFIED_DISJOINT_INTERVALS" and ("p_recepcion" not in partitions or len(partitions) < 2)):
        raise ValueError("Fuentes incompatibles con la política declarada")
    if page["analytical_coverage_complete"] is not False:
        raise ValueError("La API no puede acreditar cobertura analítica por sí sola")
    if page["consistency"] != "BEST_EFFORT_READ_COMMITTED" or page["late_events_policy"] != "REEXTRACT_OVERLAP_AND_RECALCULATE":
        raise ValueError("Política de continuidad incompatible")
    info = page["page"]
    exact(info, {"size", "has_more", "next_cursor"})
    if type(info["size"]) is not int or info["size"] != request.page_size or type(info["has_more"]) is not bool:
        raise ValueError("Paginación incoherente")
    if info["has_more"]:
        text(info["next_cursor"], 16384)
    elif info["next_cursor"] is not None:
        raise ValueError("Cursor final inesperado")
    if page["extraction_complete"] is not (not info["has_more"]):
        raise ValueError("La extracción no terminó de forma inequívoca")
    rows = page["rows"]
    if not isinstance(rows, list) or len(rows) > request.page_size or info["has_more"] and not rows:
        raise ValueError("Página incompleta o excedida")
    for row in rows:
        exact(row, ROW_KEYS)
        if row["partition"] not in partitions:
            raise ValueError("Fila atribuida a una partición ajena al lote")
        _identity_number(row["rec_iid"])
        _identity_number(row["rec_iidcuenta"])
        text(row["rec_calarma"], 128)
        if row["rec_czona"] is not None and not isinstance(row["rec_czona"], str):
            raise ValueError("Zona SQL no textual")
        when = parse_sql_stamp(row[request.time_field])
        if not parse_sql_stamp(request.desde_sql) <= when < parse_sql_stamp(request.hasta_sql):
            raise ValueError("Evento fuera de la ventana SQL declarada")
        for field in ("rec_tfechahora", "rec_tFechaRecepcion"):
            if row[field] is not None:
                parse_sql_stamp(row[field])
    return page


def assemble_pages(fetch_page, request):
    """Ensambla páginas completas con procedencia y orden verificables."""
    pages, rows, identities, cursors = [], [], set(), set()
    cursor = None
    fingerprint = None
    previous = None
    for _ in range(request.max_pages):
        page = validate_page(fetch_page(cursor), request)
        stable = {key: page[key] for key in TOP_KEYS - {"rows", "page", "extraction_complete"}}
        encoded = json.dumps(stable, ensure_ascii=False, sort_keys=True)
        if fingerprint is not None and fingerprint != encoded:
            raise ValueError("La respuesta cambió el origen o la extracción entre páginas")
        fingerprint = encoded
        for row in page["rows"]:
            identity = (page["source"], row["partition"], row["rec_iid"])
            if identity in identities:
                raise ValueError("Identidad repetida entre filas o páginas")
            identities.add(identity)
            order = (parse_sql_stamp(row[request.time_field]), row["partition"], int(row["rec_iid"]))
            if previous is not None and order <= previous:
                raise ValueError("Orden de paginación no estricto")
            previous = order
            rows.append(row)
        if len(rows) > request.max_rows:
            raise ValueError("Se alcanzó el límite total de extracción")
        pages.append(page)
        if not page["page"]["has_more"]:
            return {"pages": pages, "rows": rows, "request": request}
        cursor = page["page"]["next_cursor"]
        if cursor in cursors:
            raise ValueError("Cursor repetido sin avance")
        cursors.add(cursor)
    raise ValueError("Se alcanzó el límite de páginas sin terminar la extracción")


class _RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("La fuente API intentó redirigir la petición")


def http_timeout(seconds):
    if type(seconds) is not int or not 30 <= seconds <= 1800:
        raise ValueError("La espera HTTP debe ser un entero entre 30 y 1800 segundos")
    return seconds


def fetch_sql(base_url, token, request, timeout=DEFAULT_HTTP_TIMEOUT):
    http_timeout(timeout)
    address = urlsplit(base_url)
    if address.username or address.password or address.query or address.fragment:
        raise ValueError("La URL API no puede contener credenciales ni parámetros")
    if address.scheme not in {"http", "https"} or not address.hostname:
        raise ValueError("URL API inválida")
    if address.scheme == "http" and address.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise ValueError("HTTP se limita a loopback; la fuente remota requiere HTTPS")
    if not isinstance(token, str) or len(token) < 32 or any(ord(c) < 32 for c in token):
        raise ValueError("PROTEGE_API_TOKEN requiere un secreto local de al menos 32 caracteres")
    opener = build_opener(_RejectRedirect())

    def fetch_page(cursor):
        query = {"desde_sql": sql_stamp(request.desde_sql), "hasta_sql": sql_stamp(request.hasta_sql),
                 "page_size": request.page_size}
        if cursor is not None:
            query["cursor"] = cursor
        req = Request(base_url.rstrip("/") + "/api/v2/recepciones?" + urlencode(query),
                      headers={"X-PROTEGE-TOKEN": token, "Accept": "application/json"})
        try:
            with opener.open(req, timeout=timeout) as reply:
                if reply.headers.get_content_type() != "application/json":
                    raise ValueError("La API no devolvió JSON")
                return decode_json(reply.read(MAX_REPLY + 1))
        except HTTPError as error:
            raise ValueError(f"API devolvió HTTP {error.code}; no se publicó otro resultado") from None
        except URLError:
            raise ValueError("No se pudo comunicar con la API") from None
    return assemble_pages(fetch_page, request)


def load_b05(root):
    root = Path(root).resolve()
    if not (root/"integracion/coordinador.py").is_file():
        raise ValueError("b05-root no contiene el coordinador esperado")
    sys.path.insert(0, str(root))
    sys.path.insert(0, str(root/"motor_5_3"))
    from integracion.coordinador import build_snapshot, publish_snapshot, validate_input
    from adaptador_sql import normalizar_intermedio, preparar_intermedio
    return preparar_intermedio, normalizar_intermedio, validate_input, build_snapshot, publish_snapshot


def build_contract(extraction, b05_root, offset_minutes, evidence):
    """Conserva ambas fechas en RAW y proyecta el campo seleccionado al adaptador."""
    prepare, normalize, validate, _, _ = load_b05(b05_root)
    page = extraction["pages"][0]
    if type(offset_minutes) is not int or offset_minutes != page["sql_clock"]["normalization_offset_minutes"]:
        raise ValueError("El desfase confirmado del puente difiere de la API")
    text(evidence, 4096)
    request = extraction["request"]
    # Alias identidad permite conservar el identificador SQL de cuenta; no se
    # atribuye autorización, anonimización ni pertenencia a un dispositivo.
    aliases = {row["rec_iidcuenta"]: row["rec_iidcuenta"] for row in extraction["rows"]}
    # El adaptador original consume rec_tfechahora. Esta proyección usa el campo
    # declarado por la extracción y conserva ambas marcas originales en RAW.
    monthly = {p: [] for p in page["partitions"] if p != "p_recepcion"}
    general_rows = []
    for row in extraction["rows"]:
        if row["partition"] == "p_recepcion":
            general_rows.append(row)
        else:
            projected = {key: row[key] for key in ROW_KEYS - {"partition"}}
            projected["rec_tfechahora"] = row[request.time_field]
            monthly[row["partition"]].append(projected)
    batches = [{"table": partition, "rows": rows} for partition, rows in monthly.items()]
    intermediate = prepare(batches, source=page["source"], cuenta_aliases=aliases,
                           expected_tables=[p for p in page["partitions"] if p != "p_recepcion"])
    normalized = normalize(intermediate, {"offset_minutes": offset_minutes, "evidence": evidence,
                                          "time_basis": "SINTETICO" if page["synthetic"] else "MARCA_NO_VERIFICADA"})
    # The original adapter intentionally accepts monthly names only. An additive
    # general-source adapter preserves its identity without fake month aliases.
    general = normalize_general(general_rows,
                                source=page["source"], field=request.time_field,
                                offset=offset_minutes, synthetic=page["synthetic"])
    normalized["eventos"].extend(general)
    if not normalized["listo_para_analisis"] or len(normalized["eventos"]) != len(extraction["rows"]):
        raise ValueError("El adaptador no pudo conservar todas las recepciones")
    # RAW usa [desde,hasta); el motor incluye su corte. El último microsegundo
    # anterior a hasta representa el mismo extremo superior sin inventar filas.
    cutoff = normalize_utc(request.hasta_sql, offset_minutes) - timedelta(microseconds=1)
    # Los adaptadores trabajan por tabla. Volver al orden exacto ya comprobado
    # entre páginas, incluidos los empates de fecha entre particiones.
    by_identity = {(e["partition"], e["event_id"]): e for e in normalized["eventos"]}
    events = [by_identity[(row["partition"], row["rec_iid"])] for row in extraction["rows"]]
    for event in events:
        event["quality_flags"].extend(["extraccion_sin_cobertura_analitica_acreditada",
                                       "campo_temporal_declarado_" + request.time_field])
        if event["code"].upper() in {"NYC", "NYO"}:
            event["quality_flags"].append("codigo_administrativo_sin_homologacion_analitica")
    contract = {"contract_id": "PROTEGE.EVENTOS", "contract_version": "1.0.0",
                "id": "SQL-" + page["extraction_id"], "synthetic": page["synthetic"],
                "as_of": cutoff.isoformat(timespec="microseconds").replace("+00:00", "Z"),
                "calendar": None, "events": events, "coverage_accounts": [], "coverage_zones": [],
                "complete_snapshot": True}
    validate(contract)
    return contract


def write_secure(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, prefix=".extraccion-", delete=False) as stream:
            temporary = Path(stream.name)
            os.chmod(temporary, 0o600)
            json.dump(value, stream, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api-url", required=True)
    parser.add_argument("--desde-sql", required=True)
    parser.add_argument("--hasta-sql", required=True)
    parser.add_argument("--page-size", type=int, default=1000)
    parser.add_argument("--max-pages", type=int, default=1000)
    parser.add_argument("--max-rows", type=int, default=100000)
    parser.add_argument("--http-timeout-seconds", type=int, default=DEFAULT_HTTP_TIMEOUT,
                        help="Espera de una operación HTTP de página en segundos (30–1800)")
    parser.add_argument("--source", default="PROTEGE_SQL")
    parser.add_argument("--time-field", choices=("rec_tfechahora", "rec_tFechaRecepcion"), default="rec_tfechahora")
    parser.add_argument("--sql-offset-minutes", type=int, required=True)
    parser.add_argument("--evidencia-reloj", required=True)
    parser.add_argument("--output", type=Path, required=True, help="Contrato A1 completo")
    parser.add_argument("--raw-output", type=Path, help="Exportación RAW de auditoría local, incluye ambas fechas")
    parser.add_argument("--b05-root", type=Path, default=Path(__file__).resolve().parents[1]/"b05")
    parser.add_argument("--snapshot-output", type=Path, help="Contrato B analítico, escrito atómicamente")
    parser.add_argument("--receipt-output", type=Path, help="Recibo de procedencia y huellas A/B (requiere B)")
    args = parser.parse_args()
    try:
        if args.receipt_output and not args.snapshot_output:
            parser.error("--receipt-output requiere --snapshot-output")
        request = ExtractionRequest(args.desde_sql, args.hasta_sql, args.page_size, args.source, args.max_pages, args.max_rows, args.time_field)
        extraction = fetch_sql(args.api_url, os.environ.get("PROTEGE_API_TOKEN", ""), request, args.http_timeout_seconds)
        contract = build_contract(extraction, args.b05_root, args.sql_offset_minutes, args.evidencia_reloj)
        _, _, _, calculate, _ = load_b05(args.b05_root)
        from integracion.coordinador import JsonSizeError
        try:
            snapshot = calculate(contract) if args.snapshot_output else None
        except JsonSizeError:
            raise PublicationError("BRIDGE_OUTPUT_LIMIT", "El resultado supera 10 MiB. Reduzca la ventana SQL del lote.") from None
        publish_outputs(extraction, contract, snapshot, args.output, args.snapshot_output, args.raw_output, args.receipt_output)
        print(json.dumps({"events": len(contract["events"]), "pages": len(extraction["pages"]),
                          "synthetic": contract["synthetic"], "analytical_coverage_complete": False}))
        return 0
    except PublicationError as error:
        print(str(error), file=sys.stderr)
        return 2
    except (OSError, UnicodeError, ValueError, TypeError, KeyError, RecursionError):
        print("Extracción rechazada. Revise contrato, reloj, continuidad y disponibilidad; no se publicó un resultado analítico nuevo.", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
