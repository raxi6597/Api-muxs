# RaxStudios Update API

API intermediaria para que MUXS (Godot 4) descargue actualizaciones
APK, EXE y PCK desde itch.io sin exponer credenciales.

## Endpoints

- `GET /health` — Estado del servicio y artefactos configurados.
- `GET /version` — Metadatos de la versión disponible por plataforma.
- `GET /download/android` — Streaming de `Muxs.apk` (upload 22010854).
- `GET /download/windows` — Streaming de `Muxs.exe` (upload 22010853).
- `GET /download/pck` — Streaming de `Muxs.pck` (upload 22010855).
- `GET /download/exe` — Alias de `/download/windows`.

## Variables de entorno

| Variable       | Obligatoria | Descripción                          |
|----------------|-------------|--------------------------------------|
| `ITCH_API_KEY` | Sí          | API Key privada de itch.io.          |
| `PORT`         | No          | Render la asigna automáticamente.    |

## Upload IDs configurados

| Artefacto | Upload ID | Archivo   |
|-----------|-----------|-----------|
| APK       | 22010854  | Muxs.apk  |
| EXE       | 22010853  | Muxs.exe  |
| PCK       | 22010855  | Muxs.pck  |

## Pruebas locales

```bash
npm install
ITCH_API_KEY=xxx PORT=3000 npm start
