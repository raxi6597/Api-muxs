
'use strict';

// ============================================================
// MUXS UPDATE API
// RaxStudios
// Node.js 20+
// ============================================================

const express = require('express');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const rateLimit = require('express-rate-limit');

// ============================================================
// CONFIGURACIÓN GENERAL
// ============================================================

const app = express();

app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3000;

const ITCH_API_KEY = process.env.ITCH_API_KEY || '';

const VERSION_CONFIG = {
    current: process.env.MUXS_VERSION || '1.4.3',
    message: process.env.MUXS_MESSAGE || 'Nueva versión disponible.'
};

const BROWSER_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36';

// ============================================================
// ARCHIVOS PUBLICADOS EN ITCH.IO
// ============================================================

function getSHA256(value) {
    if (typeof value !== 'string') {
        return null;
    }

    const hash = value.trim().toLowerCase();

    return /^[a-f0-9]{64}$/.test(hash) ? hash : null;
}

const ARTIFACTS = {
    apk: {
        upload_id: 22108653,
        filename: 'Muxs.apk',
        size_bytes: 88727546,
        content_type: 'application/vnd.android.package-archive',
        sha256: '4a4180b3d2e3f1744bb5cb889b69d50da389e3db668a04b688e9238c8ff83203'
    },

    exe: {
        upload_id: 22108651,
        filename: 'Muxs.exe',
        size_bytes: 133964800,
        content_type: 'application/vnd.microsoft.portable-executable',
        sha256: '80e96a462c79fa1aae4a5bb84ddce7a2c1986b8d1a9a1f6b8a4455ca58bc7610'
    },

    pck: {
        upload_id: 22108650,
        filename: 'Muxs.pck',
        size_bytes: 4268108,
        content_type: 'application/octet-stream',
        sha256: '5c04dca1891fe93a314fdc4ab43c8be4436fe7989f54217e20145be54ae7e293'
    }
};

// ============================================================
// CONFIGURACIÓN DE DESCARGAS
// ============================================================

const DOWNLOAD_ROUTES = {
    android: 'apk',
    windows: 'exe',
    pck: 'pck'
};

const MAX_DOWNLOAD_RETRIES = 1;
const ITCH_REQUEST_TIMEOUT = 20000;
const UPSTREAM_CONNECT_TIMEOUT = 30000;

// ============================================================
// MIDDLEWARE
// ============================================================

app.disable('x-powered-by');

const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
        error: 'Demasiadas peticiones. Inténtalo más tarde.'
    }
});

const downloadLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: {
        error: 'Límite de descargas alcanzado. Espera unos minutos.'
    }
});

app.use(globalLimiter);

// ============================================================
// UTILIDADES
// ============================================================

function isValidUploadId(uploadId) {
    return Number.isSafeInteger(uploadId) && uploadId > 0;
}

function getArtifact(key) {
    const artifact = ARTIFACTS[key];

    if (!artifact || !isValidUploadId(artifact.upload_id)) {
        return null;
    }

    return artifact;
}

function safeCancelBody(response) {
    try {
        if (response && response.body) {
            response.body.cancel().catch(() => {});
        }
    } catch (_) {
        // El cuerpo ya pudo haberse cerrado.
    }
}

// ============================================================
// FETCH CON TIEMPO LÍMITE DE CONEXIÓN
// ============================================================

async function fetchWithConnectTimeout(url, options = {}) {
    const controller = new AbortController();

    const externalSignal = options.signal;

    const onExternalAbort = () => {
        controller.abort();
    };

    if (externalSignal) {
        if (externalSignal.aborted) {
            controller.abort();
        } else {
            externalSignal.addEventListener(
                'abort',
                onExternalAbort,
                { once: true }
            );
        }
    }

    const timeout = setTimeout(() => {
        controller.abort();
    }, UPSTREAM_CONNECT_TIMEOUT);

    try {
        const response = await fetch(url, {
            ...options,
            signal: controller.signal
        });

        return {
            response,
            controller
        };

    } catch (error) {
        controller.abort();
        throw error;

    } finally {
        clearTimeout(timeout);

        if (externalSignal) {
            externalSignal.removeEventListener(
                'abort',
                onExternalAbort
            );
        }
    }
}

// ============================================================
// OBTENER URL TEMPORAL DE DESCARGA DE ITCH.IO
// ============================================================

async function getItchDownloadUrl(uploadId) {

    if (!ITCH_API_KEY) {
        throw new Error('ITCH_API_KEY no está configurada');
    }

    if (!isValidUploadId(uploadId)) {
        throw new Error('Upload ID inválido');
    }

    // API oficial de itch.io para obtener el enlace de descarga.

    const endpoint =
        `https://itch.io/api/1/key/upload/${uploadId}/download`;

    const response = await fetch(endpoint, {
        method: 'GET',

        headers: {
            'Authorization': `Bearer ${ITCH_API_KEY}`,
            'Accept': 'application/json',
            'User-Agent': BROWSER_UA
        },

        redirect: 'follow',

        signal: AbortSignal.timeout(ITCH_REQUEST_TIMEOUT)
    });

    if (!response.ok) {
        safeCancelBody(response);

        throw new Error(
            `itch.io respondió HTTP ${response.status}`
        );
    }

    const contentType =
        response.headers.get('content-type') || '';

    // Caso 1: itch.io devuelve JSON con una URL temporal.

    if (contentType.includes('application/json')) {

        let data;

        try {
            data = await response.json();

        } catch (_) {
            throw new Error(
                'itch.io devolvió un JSON inválido'
            );
        }

        if (
            !data ||
            typeof data.url !== 'string' ||
            !data.url.startsWith('https://')
        ) {
            throw new Error(
                'itch.io no devolvió una URL HTTPS válida'
            );
        }

        return {
            url: data.url,
            size: Number.isSafeInteger(data.size)
                ? data.size
                : null
        };
    }

    // Caso 2: itch.io redirige directamente al CDN.

    if (
        typeof response.url === 'string' &&
        response.url.startsWith('https://')
    ) {
        return {
            url: response.url,
            size: null
        };
    }

    throw new Error(
        'No se pudo obtener una URL de descarga válida'
    );
}

// ============================================================
// VALIDAR RESPUESTA DEL CDN
// ============================================================

function isValidDownloadResponse(response, artifact) {

    if (!response || !response.ok || !response.body) {
        return false;
    }

    const contentType =
        response.headers.get('content-type') || '';

    // Evita entregar páginas de error o challenges como archivos.

    if (
        contentType.includes('text/html') ||
        contentType.includes('application/json')
    ) {
        return false;
    }

    const contentLength =
        response.headers.get('content-length');

    // Si el CDN informa el tamaño, debe coincidir con el archivo
    // que tenemos registrado.

    if (
        contentLength &&
        artifact.size_bytes > 0 &&
        Number(contentLength) !== artifact.size_bytes
    ) {
        return false;
    }

    return true;
}

// ============================================================
// OBTENER STREAM DEL ARCHIVO CON REINTENTO
// ============================================================

async function fetchUpstreamWithRetry(
    uploadId,
    artifactKey,
    artifact,
    signal
) {

    let lastError = null;

    for (
        let attempt = 0;
        attempt <= MAX_DOWNLOAD_RETRIES;
        attempt++
    ) {

        if (signal.aborted) {
            throw new Error('Descarga cancelada por el cliente');
        }

        let upstream = null;

        try {

            // Solicitar un enlace temporal nuevo.

            const signed = await getItchDownloadUrl(uploadId);

            if (signal.aborted) {
                throw new Error('Descarga cancelada');
            }

            // Solicitar el archivo al CDN de itch.io.

            const result = await fetchWithConnectTimeout(
                signed.url,
                {
                    method: 'GET',

                    headers: {
                        'User-Agent': BROWSER_UA
                    },

                    redirect: 'follow',

                    signal
                }
            );

            upstream = result.response;

            if (
                isValidDownloadResponse(upstream, artifact)
            ) {

                return {
                    signed,
                    upstream,
                    controller: result.controller
                };
            }

            const status = upstream.status;

            safeCancelBody(upstream);

            throw new Error(
                `CDN rechazó el archivo. HTTP ${status}`
            );

        } catch (error) {

            lastError = error;

            if (signal.aborted) {
                throw new Error('Descarga cancelada');
            }

            console.warn(
                `[download:${artifactKey}] Intento ${attempt + 1} fallido:`,
                error.message
            );

            if (upstream) {
                safeCancelBody(upstream);
            }
        }
    }

    throw lastError || new Error(
        'No se pudo obtener el archivo'
    );
}

// ============================================================
// CONTROLADOR DE DESCARGAS
// ============================================================

function streamArtifact(artifactKey) {

    return async (req, res) => {

        const artifact = getArtifact(artifactKey);

        if (!artifact) {

            return res.status(503).json({
                error: 'El archivo no está configurado'
            });
        }

        if (!ITCH_API_KEY) {

            return res.status(503).json({
                error: 'Servicio de descargas no configurado'
            });
        }

        const controller = new AbortController();

        let upstream = null;
        let nodeStream = null;

        let disconnected = false;

        // Detectar cuando el usuario cancela la descarga.

        const cancelDownload = () => {

            if (res.writableEnded) {
                return;
            }

            disconnected = true;

            controller.abort();

            if (upstream) {
                safeCancelBody(upstream);
            }

            if (nodeStream && !nodeStream.destroyed) {
                nodeStream.destroy();
            }
        };

        req.on('aborted', cancelDownload);

        res.on('close', () => {
            if (!res.writableEnded) {
                cancelDownload();
            }
        });

        try {

            // Obtener el stream de itch.io.

            const result = await fetchUpstreamWithRetry(
                artifact.upload_id,
                artifactKey,
                artifact,
                controller.signal
            );

            upstream = result.upstream;

            if (disconnected || controller.signal.aborted) {
                safeCancelBody(upstream);
                return;
            }

            // Configurar cabeceras de descarga.

            res.status(200);

            res.setHeader(
                'Content-Type',
                artifact.content_type
            );

            res.setHeader(
                'Content-Disposition',
                `attachment; filename="${artifact.filename}"`
            );

            res.setHeader(
                'Cache-Control',
                'no-store, no-cache, must-revalidate'
            );

            res.setHeader(
                'Pragma',
                'no-cache'
            );

            res.setHeader(
                'X-Content-Type-Options',
                'nosniff'
            );

            res.setHeader(
                'X-Download-Options',
                'noopen'
            );

            // El tamaño del CDN tiene prioridad.
            // No se inventa Content-Length si no está disponible.

            const contentLength =
                upstream.headers.get('content-length') ||
                (
                    result.signed.size
                        ? String(result.signed.size)
                        : null
                );

            if (contentLength) {
                res.setHeader(
                    'Content-Length',
                    contentLength
                );
            }

            // Convertir Web ReadableStream a Node Readable.

            nodeStream = Readable.fromWeb(upstream.body);

            // Transmitir sin guardar el archivo completo en RAM.

            await pipeline(nodeStream, res);

            console.log(
                `[download:${artifactKey}] Descarga completada`
            );

        } catch (error) {

            if (
                disconnected ||
                controller.signal.aborted ||
                error.name === 'AbortError'
            ) {
                console.log(
                    `[download:${artifactKey}] Cliente desconectado`
                );

                return;
            }

            console.error(
                `[download:${artifactKey}] Error:`,
                error.message
            );

            if (!res.headersSent && !res.destroyed) {

                res.status(502).json({
                    error: 'No se pudo completar la descarga',
                    retry: true
                });

            } else if (!res.destroyed) {

                res.destroy(error);
            }

        } finally {

            req.removeListener('aborted', cancelDownload);
        }
    };
}

// ============================================================
// GENERAR INFORMACIÓN DE VERSIONES
// ============================================================

function getPlatformInfo(key, route) {

    const artifact = ARTIFACTS[key];

    return {
        download_url: route,
        filename: artifact.filename,
        size_bytes: artifact.size_bytes,
        sha256: artifact.sha256
    };
}

// ============================================================
// ENDPOINT: HEALTH
// ============================================================

app.get('/health', (req, res) => {

    const artifactsStatus = {};

    for (const [key, artifact] of Object.entries(ARTIFACTS)) {

        artifactsStatus[key] = {
            configured: isValidUploadId(artifact.upload_id),
            hash_configured: Boolean(artifact.sha256),
            size_bytes: artifact.size_bytes,
            filename: artifact.filename
        };
    }

    res.set('Cache-Control', 'no-store');

    res.json({
        status: 'ok',

        service: 'raxstudios-update-api',

        version: VERSION_CONFIG.current,

        itch_key_configured: Boolean(ITCH_API_KEY),

        artifacts: artifactsStatus,

        timestamp: new Date().toISOString()
    });
});

// ============================================================
// ENDPOINT: VERSION
// ============================================================

app.get('/version', (req, res) => {

    res.set('Cache-Control', 'no-store');

    res.json({

        version: {

            current: VERSION_CONFIG.current,

            message: VERSION_CONFIG.message,

            platforms: {

                android: getPlatformInfo(
                    'apk',
                    '/download/android'
                ),

                windows: getPlatformInfo(
                    'exe',
                    '/download/windows'
                ),

                pck: getPlatformInfo(
                    'pck',
                    '/download/pck'
                )
            }
        }
    });
});

// ============================================================
// ENDPOINTS: DESCARGAS
// ============================================================

app.get(
    '/download/android',
    downloadLimiter,
    streamArtifact('apk')
);

app.get(
    '/download/windows',
    downloadLimiter,
    streamArtifact('exe')
);

app.get(
    '/download/exe',
    downloadLimiter,
    streamArtifact('exe')
);

app.get(
    '/download/pck',
    downloadLimiter,
    streamArtifact('pck')
);

// ============================================================
// ENDPOINT: 404
// ============================================================

app.use((req, res) => {

    res.status(404).json({
        error: 'Endpoint no encontrado',
        path: req.path
    });
});

// ============================================================
// MANEJO GLOBAL DE ERRORES
// ============================================================

app.use((err, req, res, next) => {

    console.error('[server:error]', err.message);

    if (res.headersSent) {
        return next(err);
    }

    res.status(500).json({
        error: 'Error interno del servidor'
    });
});

// ============================================================
// INICIAR SERVIDOR
// ============================================================

const server = app.listen(PORT, '0.0.0.0', () => {

    console.log('====================================');
    console.log(' RAXSTUDIOS - MUXS UPDATE API');
    console.log('====================================');

    console.log(`[server] Puerto: ${PORT}`);

    console.log(
        `[server] Versión: ${VERSION_CONFIG.current}`
    );

    console.log(
        `[server] itch.io API: ${ITCH_API_KEY ? 'Configurada' : 'NO CONFIGURADA'}`
    );

    for (const [key, artifact] of Object.entries(ARTIFACTS)) {

        console.log(
            `[server] ${key.toUpperCase()}:`,
            `ID=${artifact.upload_id}`,
            `SHA256=${artifact.sha256 ? 'OK' : 'FALTA'}`
        );
    }

    console.log('====================================');
});

// Configuración para Render.

server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;
server.requestTimeout = 120000;

// ============================================================
// CIERRE CONTROLADO
// ============================================================

function shutdown(signal) {

    console.log(`[server] Recibida señal ${signal}`);

    server.close((error) => {

        if (error) {
            console.error('[server] Error al cerrar:', error);
            process.exit(1);
        }

        console.log('[server] Servidor cerrado correctamente');

        process.exit(0);
    });

    setTimeout(() => {
        console.error('[server] Tiempo de cierre agotado');
        process.exit(1);
    }, 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
