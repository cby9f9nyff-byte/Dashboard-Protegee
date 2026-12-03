"""Adaptación OFFLINE de exportaciones SQL a eventos locales SOFTGUARD.

No abre conexiones ni ejecuta SQL. El formato intermedio conserva la marca SQL
sin atribuirle zona horaria; sólo un reloj explícito permite normalizar el lote.
"""
from __future__ import annotations

import argparse
import copy
import json
import re
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

VERSION = "5.2-adaptador-offline"
TABLE = re.compile(r"p_recepcion([0-9]{4})([0-9]{2})\Z")
TIME_FIELDS = ("rec_tfechahora", "rec_tFechaRecepcion", "rec_tFechaProceso")


def _texto(value, name):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name}: texto no vacío requerido")
    return value.strip()


def _clave(value):
    # Los IDs SQL int pueden exportarse como int o texto; no aceptar bool/float.
    if type(value) is int:
        return str(value)
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _rec_iid(value):
    # Sólo rec_iid tiene tipo SQL int documentado: una representación textual
    # con ceros/signo no crea otra identidad. No aplicar esta regla a zonas.
    if type(value) is int:
        return str(value)
    if isinstance(value, str) and re.fullmatch(r"[+-]?[0-9]+", value.strip()):
        return str(int(value.strip()))
    return None


def _tabla(value):
    value = _texto(value, "table")
    match = TABLE.fullmatch(value)
    if not match or not 1 <= int(match[2]) <= 12 or not 1 <= int(match[1]) <= 9999:
        raise ValueError("table: nombre mensual p_recepcionAAAAMM válido requerido")
    return value


def _fecha_sql(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Marca SQL faltante o no textual")
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?", value.strip()):
        raise ValueError("Marca SQL requiere fecha y hora ISO completa, sin zona")
    # Python 3.10 acepta fracciones de tres o seis dígitos. El contrato admite de uno a seis.
    seconds, dot, fraction = value.strip().partition(".")
    result = datetime.fromisoformat(seconds + (dot + fraction.ljust(6, "0") if dot else ""))
    if result.tzinfo is not None:
        raise ValueError("La marca SQL intermedia debe conservarse sin zona horaria")
    return result


def _alias_map(values):
    if not isinstance(values, dict):
        raise ValueError("cuenta_aliases: correspondencia explícita requerida")
    result, used = {}, set()
    for key, alias in values.items():
        key = _clave(key)
        alias = _texto(alias, "alias")
        if key is None or key in result:
            raise ValueError("Claves de cuenta inválidas o repetidas en alias")
        if alias in used:
            raise ValueError("Alias de cuenta no inyectivos: pueden mezclar cuentas")
        result[key] = alias
        used.add(alias)
    return result


def _index_cuentas(cuentas):
    if cuentas is None:
        return None
    result = defaultdict(int)
    if not isinstance(cuentas, list):
        raise ValueError("cuentas: lista exportada o null requerida")
    for row in cuentas:
        if not isinstance(row, dict) or _clave(row.get("cue_iid")) is None:
            raise ValueError("Catálogo de cuentas sin cue_iid válido")
        result[_clave(row["cue_iid"])] += 1
    return result


def _index_zonas(zonas, code_field):
    if zonas is None:
        return None
    if not code_field:
        raise ValueError("zona_code_field obligatorio: el contrato no acredita su nombre SQL")
    code_field = _texto(code_field, "zona_code_field")
    if not isinstance(zonas, list):
        raise ValueError("zonas: lista exportada o null requerida")
    result = defaultdict(int)
    for row in zonas:
        if not isinstance(row, dict) or _clave(row.get("zon_iidcuenta")) is None:
            raise ValueError("Catálogo de zonas sin zon_iidcuenta válido")
        code = row.get(code_field)
        if not isinstance(code, str):
            raise ValueError("Código de catálogo de zona debe ser texto; no convertir números")
        result[(_clave(row["zon_iidcuenta"]), code.strip())] += 1
    return result


def _catalog_status(index, key):
    if index is None:
        return "no_suministrado", None
    count = index.get(key, 0)
    return ("sin_coincidencia" if count == 0 else "unico" if count == 1 else "ambiguo"), count


def preparar_intermedio(lotes, *, source, cuenta_aliases, cuentas=None, zonas=None,
                        zona_code_field=None, expected_tables=None):
    """Una fila exportada produce una fila intermedia; no hay JOIN ni fanout.

    Cuenta se sustituye por alias explícito. No se copian nombres, observaciones,
    contenidos, receptores o puertos. Un bloqueo nunca elimina la fila intermedia.
    """
    source = _texto(source, "source")
    aliases = _alias_map(cuenta_aliases)
    ci, zi = _index_cuentas(cuentas), _index_zonas(zonas, zona_code_field)
    if not isinstance(lotes, list):
        raise ValueError("lotes: lista de {table, rows} requerida")
    if expected_tables is not None and not isinstance(expected_tables, list):
        raise ValueError("expected_tables: lista explícita o null requerida")
    required = sorted({_tabla(t) for t in expected_tables or []})
    tables, seen, rows, issues, blocks = set(), set(), [], [], []
    for batch in lotes:
        if not isinstance(batch, dict):
            raise ValueError("Cada lote requiere table y rows")
        table = _tabla(batch.get("table"))
        tables.add(table)
        if not isinstance(batch.get("rows"), list):
            raise ValueError("rows: lista de filas exportadas requerida")
        for raw in batch["rows"]:
            if not isinstance(raw, dict):
                raise ValueError("Cada fila exportada debe ser un objeto")
            pos = len(rows)
            flags, row_blocks = [], []
            eid, account_key = _rec_iid(raw.get("rec_iid")), _clave(raw.get("rec_iidcuenta"))
            alias = aliases.get(account_key) if account_key is not None else None
            if eid is None:
                row_blocks.append("event_id_ausente_o_invalido")
            else:
                identity = (source, table, eid)
                if identity in seen:
                    raise ValueError(f"Identidad repetida en la misma partición: {table}, fila {pos}")
                seen.add(identity)
            if account_key is None:
                row_blocks.append("cuenta_ausente_o_invalida")
            elif alias is None:
                row_blocks.append("cuenta_sin_alias_autorizado")
            raw_zone = raw.get("rec_czona")
            if raw_zone is None or isinstance(raw_zone, str) and not raw_zone.strip():
                zone = None
                flags.append("zona_ausente")
            elif isinstance(raw_zone, str):
                zone = raw_zone.strip()
            else:
                zone = None
                row_blocks.append("zona_no_textual")
            raw_code = raw.get("rec_calarma")
            code = raw_code.strip() if isinstance(raw_code, str) and raw_code.strip() else None
            if code is None:
                row_blocks.append("codigo_ausente_o_no_textual")
            times = {}
            for field in TIME_FIELDS:
                value = raw.get(field)
                # Datos JSON esperados; datetime se admite sólo para invocación local Python.
                times[field] = value.isoformat() if isinstance(value, datetime) else value if value is None or isinstance(value, (str, int, float, bool)) else None
            try:
                _fecha_sql(times["rec_tfechahora"])
            except (ValueError, TypeError):
                row_blocks.append("marca_sql_ausente_invalida_o_con_zona")
            ac_status, ac_count = _catalog_status(ci, account_key)
            zo_status, zo_count = _catalog_status(zi, (account_key, zone))
            if ac_status != "unico":
                flags.append("cuenta_catalogo_" + ac_status)
            if zone is not None and zo_status != "unico":
                flags.append("zona_catalogo_" + zo_status)
            row = {"source": source, "partition": table, "event_id": eid, "account": alias,
                   "zone": zone, "device": None, "protocol": "SOFTGUARD", "code": code,
                   "timestamps_sql": times, "time_basis": "MARCA_NO_VERIFICADA",
                   "catalogo_cuenta": {"estado": ac_status, "coincidencias": ac_count},
                   "catalogo_zona": {"estado": zo_status, "coincidencias": zo_count},
                   "quality_flags": flags, "bloqueos": row_blocks}
            rows.append(row)
            for flag in flags:
                issues.append({"fila": pos, "tipo": flag})
            blocks.extend({"fila": pos, "tipo": flag} for flag in row_blocks)
    missing = sorted(set(required) - tables)
    if missing:
        issues.append({"tipo": "particiones_requeridas_ausentes", "tablas": missing})
        for row in rows:
            row["quality_flags"].append("particiones_requeridas_ausentes")
    return {"version": VERSION, "etapa": "INTERMEDIO_SQL_SIN_ZONA", "source": source,
            "filas": rows, "bloqueos": blocks, "incidencias": issues,
            "tablas_presentes": sorted(tables), "tablas_requeridas": required, "tablas_ausentes": missing,
            "listo_para_analisis": False, "cobertura_completa": False,
            "limites": ["La presencia de meses no demuestra extracción completa ni estado inicial",
                        "Los alias son declarados; este módulo no certifica autorización o anonimización",
                        "Sin conexiones, consultas SQL, acciones externas o identidad física inferida"]}


@dataclass(frozen=True)
class ConfigReloj:
    offset_minutes: int
    evidence: str
    time_basis: str = "MARCA_NO_VERIFICADA"
    semantic_evidence: str | None = None

    def __post_init__(self):
        if type(self.offset_minutes) is not int or not -840 <= self.offset_minutes <= 840:
            raise ValueError("offset_minutes: entero explícito entre -840 y 840")
        _texto(self.evidence, "evidence de convención horaria")
        if self.time_basis not in ("MARCA_NO_VERIFICADA", "SINTETICO", "RECEPCION_VERIFICADA"):
            raise ValueError("time_basis no admitida")
        if self.time_basis == "RECEPCION_VERIFICADA":
            _texto(self.semantic_evidence, "semantic_evidence de recepción")


def normalizar_intermedio(intermedio, reloj=None):
    """Normalización atómica: si hay bloqueos, eventos=[], con intermedio intacto.

    Un offset explícito permite ordenar marcas en UTC, no demostrar duración física.
    MARCA_NO_VERIFICADA se conserva salvo una declaración separada y documentada.
    """
    if not isinstance(intermedio, dict) or not isinstance(intermedio.get("filas"), list):
        raise ValueError("Intermedio con filas requerido")
    original = copy.deepcopy(intermedio)
    blocks = copy.deepcopy(intermedio.get("bloqueos", []))
    issues = copy.deepcopy(intermedio.get("incidencias", []))
    source = _texto(intermedio.get("source"), "source")
    cfg = ConfigReloj(**reloj) if isinstance(reloj, dict) else reloj
    if cfg is not None and not isinstance(cfg, ConfigReloj):
        raise ValueError("reloj: ConfigReloj, objeto de configuración o null")
    if cfg is None:
        blocks.append({"tipo": "reloj_no_configurado", "explicacion": "No se asigna zona horaria por defecto"})
    seen, parsed = set(), []
    for pos, row in enumerate(intermedio["filas"]):
        if not isinstance(row, dict):
            raise ValueError("Fila intermedia inválida")
        row_blocks = list(row.get("bloqueos", []))
        eid, account = row.get("event_id"), row.get("account")
        canonical_eid = _rec_iid(eid)
        if not isinstance(eid, str) or canonical_eid is None:
            row_blocks.append("event_id_ausente_o_invalido")
        elif canonical_eid != eid:
            row_blocks.append("event_id_no_canonico")
        if not isinstance(account, str) or not account.strip():
            row_blocks.append("cuenta_sin_alias_autorizado")
        if row.get("source") != source:
            row_blocks.append("source_inconsistente")
        table = _tabla(row.get("partition"))
        if canonical_eid is not None:
            uid = (source, table, canonical_eid)
            if uid in seen:
                raise ValueError("Identidad repetida en intermedio")
            seen.add(uid)
        zone = row.get("zone")
        if zone is not None and (not isinstance(zone, str) or not zone.strip()):
            row_blocks.append("zona_no_textual_o_vacia")
        if not isinstance(row.get("code"), str) or not row["code"].strip():
            row_blocks.append("codigo_ausente_o_no_textual")
        flags = row.get("quality_flags", [])
        if not isinstance(flags, list) or any(not isinstance(flag, str) or not flag.strip() for flag in flags):
            raise ValueError("quality_flags requiere lista de textos")
        try:
            dt = _fecha_sql(row.get("timestamps_sql", {}).get("rec_tfechahora"))
        except (ValueError, TypeError):
            dt = None
            row_blocks.append("marca_sql_ausente_invalida_o_con_zona")
        blocks.extend({"fila": pos, "tipo": flag} for flag in set(row_blocks))
        parsed.append((row, dt))
    # Evitar repetir bloqueos que se revalidaron, sin eliminar información de filas.
    unique_blocks, seen_blocks = [], set()
    for block in blocks:
        key = json.dumps(block, sort_keys=True, ensure_ascii=False)
        if key not in seen_blocks:
            unique_blocks.append(block)
            seen_blocks.add(key)
    events = []
    if not unique_blocks:
        tz = timezone(timedelta(minutes=cfg.offset_minutes))
        for row, dt in parsed:
            flags = list(row.get("quality_flags", []))
            if cfg.time_basis == "MARCA_NO_VERIFICADA" and "marca_temporal_no_verificada" not in flags:
                flags.append("marca_temporal_no_verificada")
            if intermedio.get("tablas_ausentes") and "particiones_requeridas_ausentes" not in flags:
                flags.append("particiones_requeridas_ausentes")
            events.append({"source": source, "partition": row["partition"], "event_id": row["event_id"],
                           "account": row["account"], "zone": row["zone"], "device": None,
                           "protocol": "SOFTGUARD", "code": row["code"],
                           "recorded_at": dt.replace(tzinfo=tz).astimezone(timezone.utc).isoformat(),
                           "time_basis": cfg.time_basis, "quality_flags": flags})
    return {"version": VERSION, "etapa": "NORMALIZACION_OFFLINE", "eventos": events,
            "intermedio": original, "bloqueos": unique_blocks, "incidencias": issues,
            "listo_para_analisis": not unique_blocks, "cobertura_completa": False,
            "reloj_declarado": None if cfg is None else {"offset_minutes": cfg.offset_minutes,
                "evidence": cfg.evidence, "time_basis": cfg.time_basis, "semantic_evidence": cfg.semantic_evidence},
            "limites": ["Un lote válido puede tener calidad parcial; revisar quality_flags",
                        "No genera cobertura completa ni estado inicial por defecto",
                        "El offset fijo no implementa cambios históricos de horario",
                        "No sustituye consola ni modifica la atención de alarmas"]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--stage", choices=("intermediate", "normalized"), default="intermediate")
    args = parser.parse_args()
    try:
        data = json.loads(args.input.read_text(encoding="utf-8"))
        cfg = json.loads(args.config.read_text(encoding="utf-8"))
        inter = preparar_intermedio(data["lotes"], source=cfg["source"], cuenta_aliases=cfg["cuenta_aliases"],
            cuentas=data.get("cuentas"), zonas=data.get("zonas"), zona_code_field=cfg.get("zona_code_field"),
            expected_tables=cfg.get("expected_tables"))
        result = inter if args.stage == "intermediate" else normalizar_intermedio(inter, cfg.get("reloj"))
    except (ValueError, KeyError, TypeError) as error:
        parser.error(str(error))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    print(f"Etapa {args.stage} guardada; filas conservadas: {len(inter['filas'])}; listo: {result['listo_para_analisis']}")
    return 2 if args.stage == "normalized" and not result["listo_para_analisis"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
