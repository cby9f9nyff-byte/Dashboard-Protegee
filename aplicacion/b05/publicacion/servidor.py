"""Publicación local de la interfaz y una instantánea analítica configurada."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit
import argparse
import json
import mimetypes

ROOT = Path(__file__).resolve().parents[1]
MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024
FIXTURES = frozenset({
    'fixture-p0.json', 'fixture-sin-calendario.json', 'fixture-p1.json',
    'fixture-p1-sin-calendario.json', 'fixture-p1-desactivado.json',
    'fixture-p2.json', 'fixture-p2-sin-calendario.json',
})


def configuration(path=None, *, development=False, snapshot_file=None):
    values = {'snapshot_url': None, 'refresh_interval_seconds': 30}
    if path is not None:
        source = json.loads(Path(path).read_text(encoding='utf-8'))
        if not isinstance(source, dict) or set(source) - (values.keys() | {'snapshot_mode'}):
            raise ValueError('Configuración desconocida. Use config/fuente.example.json')
        values.update(source)
    interval = values['refresh_interval_seconds']
    if type(interval) is not int or not 1 <= interval <= 3600:
        raise ValueError('refresh_interval_seconds debe ser entero de 1 a 3600')
    endpoint = values['snapshot_url']
    if endpoint is not None:
        if not isinstance(endpoint, str) or not endpoint.startswith('/') or endpoint.startswith('//'):
            raise ValueError('snapshot_url debe ser una ruta del mismo origen o null')
        parsed = urlsplit(endpoint)
        if parsed.netloc or parsed.scheme or parsed.fragment or '\\' in endpoint or any(ord(c) < 32 for c in endpoint):
            raise ValueError('snapshot_url inválida')
    if snapshot_file is not None:
        if endpoint not in (None, '/api/instantanea'):
            raise ValueError('--snapshot-file publica en /api/instantanea. Quite snapshot_url personalizada')
        values['snapshot_url'] = '/api/instantanea'
    default_mode = 'independent_batches' if values['snapshot_url'] == '/api/instantanea' else 'rolling_7d'
    mode = values.get('snapshot_mode', default_mode)
    if mode not in ('independent_batches', 'rolling_7d'):
        raise ValueError('snapshot_mode debe ser independent_batches o rolling_7d')
    return {**values, 'snapshot_mode': mode, 'development': bool(development)}


def resolve_route(url, *, development=False, fixtures_dir=None):
    path = unquote(urlsplit(url).path)
    if '\\' in path or '\x00' in path or '..' in path.split('/'):
        return None
    relative = {'/': 'app/index.html', '/index.html': 'app/index.html'}.get(path, path.lstrip('/'))
    file = (ROOT / relative).resolve()
    if file.is_relative_to((ROOT / 'app').resolve()) and file.suffix in {'.html', '.css', '.js'} and file.is_file():
        return file
    if development and fixtures_dir is not None and path.startswith('/datos/'):
        name = path.removeprefix('/datos/')
        if name in FIXTURES:
            directory = Path(fixtures_dir).resolve()
            fixture = (directory / name).resolve()
            if fixture.parent == directory and fixture.is_file():
                return fixture
    return None


class Local(BaseHTTPRequestHandler):
    runtime_config = configuration()
    snapshot_file = None
    fixtures_dir = None

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/configuracion.json':
            self.send_bytes(json.dumps(self.runtime_config, ensure_ascii=False).encode('utf-8'), 'application/json')
            return
        if path == '/api/instantanea' and self.snapshot_file is not None:
            try:
                with self.snapshot_file.open('rb') as source:
                    data = source.read(MAX_SNAPSHOT_BYTES + 1)
            except OSError:
                self.send_error(503, 'Instantanea no disponible')
                return
            if len(data) > MAX_SNAPSHOT_BYTES:
                self.send_error(503, 'Instantanea excede 10 MiB')
                return
            self.send_bytes(data, 'application/json')
            return
        file = resolve_route(self.path, development=self.runtime_config['development'], fixtures_dir=self.fixtures_dir)
        if file is None:
            self.send_error(404)
            return
        self.send_bytes(file.read_bytes(), mimetypes.guess_type(str(file))[0] or 'application/octet-stream')

    def send_bytes(self, data, mime):
        self.send_response(200)
        self.send_header('Content-Type', mime + '; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        print(fmt % args, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=18780)
    parser.add_argument('--config', type=Path, help='Configuración local sin credenciales')
    parser.add_argument('--snapshot-file', type=Path, help='JSON completo publicado por el motor')
    parser.add_argument('--development', action='store_true', help='Habilita ensayos sintéticos explícitos')
    parser.add_argument('--fixtures-dir', type=Path, help='Carpeta datos del paquete de evidencias')
    args = parser.parse_args()
    if args.fixtures_dir is not None and not args.development:
        parser.error('--fixtures-dir requiere --development')
    if args.snapshot_file is not None and args.snapshot_file.suffix.lower() != '.json':
        parser.error('--snapshot-file requiere un archivo .json')
    try:
        Local.runtime_config = configuration(args.config, development=args.development, snapshot_file=args.snapshot_file)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    Local.snapshot_file = args.snapshot_file.resolve() if args.snapshot_file else None
    Local.fixtures_dir = args.fixtures_dir.resolve() if args.fixtures_dir else None
    server = ThreadingHTTPServer(('127.0.0.1', args.port), Local)
    print(f'PROTEGE // MONITOR B0.5 http://127.0.0.1:{server.server_port}/', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
