"""Entrada del piloto -ExtractOnce. Los números de salida representan códigos estables."""
import argparse
from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import socket
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class Failure(Exception):
    """El código lo elige este proceso. Ningún mensaje externo se imprime."""


@contextmanager
def stage(code):
    try:
        yield
    except Failure:
        raise
    except Exception:
        raise Failure(code) from None


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Failure("BRIDGE_ARGUMENTS")


def arguments(argv):
    p = Parser(description=__doc__, allow_abbrev=False)
    for name in ("api-url", "desde-sql", "hasta-sql", "evidencia-reloj"):
        p.add_argument("--" + name, required=True)
    p.add_argument("--sql-offset-minutes", type=int, required=True)
    p.add_argument("--page-size", type=int, default=1000)
    p.add_argument("--max-pages", type=int, default=1000)
    p.add_argument("--max-rows", type=int, default=100000)
    p.add_argument("--http-timeout-seconds", type=int, help="Espera HTTP por página en segundos (30–1800)")
    p.add_argument("--source", default="PROTEGE_SQL")
    p.add_argument("--time-field", choices=("rec_tfechahora", "rec_tFechaRecepcion"), default="rec_tfechahora")
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--snapshot-output", type=Path, required=True)
    p.add_argument("--raw-output", type=Path)
    p.add_argument("--receipt-output", type=Path)
    p.add_argument("--b05-root", type=Path, default=Path(__file__).resolve().parents[1] / "b05")
    return p.parse_args(argv)


def http_failure(response, original, known):
    status = response.code
    if status in (401, 403):
        return "BRIDGE_HTTP_AUTH"
    if status == 429:
        return "BRIDGE_HTTP_BUSY"
    if 300 <= status <= 399:
        return "BRIDGE_HTTP_REDIRECT"
    if response.headers.get_content_type() == "application/json":
        try:
            data = response.read(2049)
            if len(data) <= 2048:
                problem = original.decode_json(data)
                if isinstance(problem, dict) and set(problem) == {"error"} and isinstance(problem["error"], str):
                    if status == 503 and problem["error"] == "SOURCE_UNAVAILABLE":
                        stages = response.headers.get_all("X-PROTEGE-SQL-Stage", [])
                        if len(stages) == 1 and stages[0] in ("CONNECTION_OPEN", "PERMISSION_CHECK", "CATALOG_READ", "PAGE_READ"):
                            return "API_SQL_" + stages[0] + "_FAILED"
                    candidate = "API_" + problem["error"]
                    if candidate in known:
                        return candidate
        except (ValueError, RecursionError, OSError, http.client.HTTPException):
            pass
    if 400 <= status < 500:
        return "BRIDGE_HTTP_4XX"
    if 500 <= status < 600:
        return "BRIDGE_HTTP_5XX"
    return "BRIDGE_HTTP_UNEXPECTED"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise Failure("BRIDGE_HTTP_REDIRECT")


def fetch(base, token, req, original, known, timeout=None):
    with stage("BRIDGE_ARGUMENTS"):
        timeout = original.http_timeout(original.DEFAULT_HTTP_TIMEOUT if timeout is None else timeout)
        target = urlsplit(base)
        if (target.scheme != "http" or target.hostname != "127.0.0.1" or not target.port
                or target.username is not None or target.password is not None or target.path not in ("", "/")
                or target.query or target.fragment):
            raise Failure("BRIDGE_ARGUMENTS")
    if not isinstance(token, str) or not 32 <= len(token) <= 512 or not all(33 <= ord(c) <= 126 for c in token):
        raise Failure("BRIDGE_AUTH_CONFIG")
    opener = build_opener(ProxyHandler({}), NoRedirect())

    def next_page(cursor):
        params = {"desde_sql": original.sql_stamp(req.desde_sql), "hasta_sql": original.sql_stamp(req.hasta_sql),
                  "page_size": req.page_size}
        if cursor is not None:
            params["cursor"] = cursor
        request = Request(base.rstrip("/") + "/api/v2/recepciones?" + urlencode(params),
                          headers={"X-PROTEGE-TOKEN": token, "Accept": "application/json"})
        try:
            with opener.open(request, timeout=timeout) as reply:
                if reply.status != 200:
                    raise Failure("BRIDGE_HTTP_UNEXPECTED")
                if reply.headers.get_content_type() != "application/json":
                    raise Failure("BRIDGE_HTTP_CONTENT_TYPE")
                data = reply.read(original.MAX_REPLY + 1)
        except HTTPError as error:
            with error:
                raise Failure(http_failure(error, original, known)) from None
        except (TimeoutError, socket.timeout):
            raise Failure("BRIDGE_HTTP_TIMEOUT") from None
        except URLError as error:
            if isinstance(error.reason, (TimeoutError, socket.timeout)):
                raise Failure("BRIDGE_HTTP_TIMEOUT") from None
            raise Failure("BRIDGE_HTTP_TRANSPORT") from None
        except (OSError, http.client.HTTPException):
            raise Failure("BRIDGE_HTTP_TRANSPORT") from None
        with stage("BRIDGE_JSON_INVALID"):
            return original.decode_json(data)

    try:
        return original.assemble_pages(next_page, req)
    except ValueError as error:
        continuity = {"La respuesta cambió el origen o la extracción entre páginas",
                      "Identidad repetida entre filas o páginas", "Orden de paginación no estricto",
                      "Se alcanzó el límite total de extracción", "Cursor repetido sin avance",
                      "Se alcanzó el límite de páginas sin terminar la extracción"}
        raise Failure("BRIDGE_PAGINATION" if str(error) in continuity else "BRIDGE_RAW_CONTRACT") from None
    except (TypeError, KeyError, OverflowError, RecursionError):
        raise Failure("BRIDGE_RAW_CONTRACT") from None


def run(args, known):
    with stage("BRIDGE_IMPORT"):
        if __package__:
            from . import actualizar as original
        else:
            import actualizar as original
        _, _, _, calculate, _ = original.load_b05(args.b05_root)
        from integracion.coordinador import JsonSizeError
    with stage("BRIDGE_OUTPUT_PATH"):
        paths = [p.resolve() for p in (args.output, args.snapshot_output, args.raw_output, args.receipt_output)
                 if p is not None]
        if len(set(paths)) != len(paths):
            raise Failure("BRIDGE_OUTPUT_PATH")
    with stage("BRIDGE_ARGUMENTS"):
        req = original.ExtractionRequest(args.desde_sql, args.hasta_sql, args.page_size, args.source,
                                         args.max_pages, args.max_rows, args.time_field)
    batch = fetch(args.api_url, os.environ.get("PROTEGE_API_TOKEN"), req, original, known, args.http_timeout_seconds)
    if batch["pages"][0]["sql_clock"]["normalization_offset_minutes"] != args.sql_offset_minutes:
        raise Failure("BRIDGE_CLOCK_MISMATCH")
    with stage("BRIDGE_ADAPTER_A"):
        a = original.build_contract(batch, args.b05_root, args.sql_offset_minutes, args.evidencia_reloj)
    with stage("BRIDGE_ENGINE_B"):
        try:
            b = calculate(a)
        except JsonSizeError:
            raise Failure("BRIDGE_OUTPUT_LIMIT") from None
    try:
        original.publish_outputs(batch, a, b, args.output, args.snapshot_output, args.raw_output, args.receipt_output)
    except original.PublicationError as error:
        raise Failure(error.code) from None


def main(argv=None):
    try:
        codes = json.loads(Path(__file__).with_name("codigos_extraccion.json").read_text(encoding="ascii"))["codes"]
        exits = {name: int(status) for status, name in codes.items()}
    except Exception:
        print("BRIDGE_INTERNAL", file=sys.stderr)
        return 33
    try:
        run(arguments(argv), exits)
        return 0
    except Failure as failure:
        code = failure.args[0] if failure.args and failure.args[0] in exits else "BRIDGE_INTERNAL"
    except Exception:
        code = "BRIDGE_INTERNAL"
    print(code, file=sys.stderr)
    return exits[code]


if __name__ == "__main__":
    raise SystemExit(main())
