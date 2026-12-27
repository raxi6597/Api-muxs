// server.js
const express = require('express');
const { Readable } = require('stream');
const rateLimit = require('express-rate-limit');

const app = express();
app.set('trust proxy', 1);

// ==================== Configuración ====================
const ITCH_API_KEY = process.env.ITCH_API_KEY;

// Upload IDs reales de itch.io y hashes SHA-256 verificados
const ARTIFACTS = {
  apk: {
    upload_id: 22010854,
    filename: 'Muxs.apk',
    content_type: 'application/vnd.android.package-archive',
    size_bytes: 88600000,
    sha256: '7ed10f89702f45ac56a0a0391b4afa80e1ad98650886e10fffc84413bc461d27'
  },
  exe: {
    upload_id: 22010853,
    filename: 'Muxs.exe',
    content_type: 'application/vnd.microsoft.portable-executable',
    size_bytes: 0,
    sha256: '069672aac876778dd4616df0c00316e4f3d92d9773a4335365788a13d4d150d3'
  },
  pck: {
    upload_id: 22010855,
    filename: 'Muxs.pck',
    content_type: 'application/octet-stream',
    size_bytes: 0,
    sha256: '5c04dca1891fe93a314fdc4ab43c8be4436fe7989f54217e20145be54ae7e293'
  }
};

const VERSION_CONFIG = {
  current: '1.4.0',
  message: 'Nueva versión disponible.',
  platforms: {
    android: {
      download_url: '/download/android',
      filename: ARTIFACTS.apk.filename,
      size_bytes: ARTIFACTS.apk.size_bytes,
      sha256: ARTIFACTS.apk.sha256
    },
    windows: {
      download_url: '/download/windows',
      filename: ARTIFACTS.exe.filename,
      size_bytes: ARTIFACTS.exe.size_bytes,
      sha256: ARTIFACTS.exe.sha256
    },
    pck: {
      download_url: '/download/pck',
      filename: ARTIFACTS.pck.filename,
      size_bytes: ARTIFACTS.pck.size_bytes,
      sha256: ARTIFACTS.pck.sha256
    }
  }
};

// ==================== Middleware ====================
app.use(express.json());

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Demasiadas peticiones. Inténtalo más tarde.' }
});
app.use(globalLimiter);

const downloadLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Límite de descargas alcanzado. Espera unos minutos.' }
});

// ==================== Utilidades ====================

async function getItchDownloadUrl(uploadId) {
  if (!ITCH_API_KEY) {
    throw new Error('ITCH_API_KEY no configurada');
  }
  if (!uploadId || uploadId <= 0) {
    throw new Error('upload_id no configurado para este artefacto');
  }

  const endpoint = `https://itch.io/api/1/key/upload/${uploadId}/download`;

  const response = await fetch(endpoint, {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${ITCH_API_KEY}`,
      'Accept': 'application/json'
    }
  });

  if (!response.ok) {
    throw new Error(`itch.io respondió HTTP ${response.status}`);
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error('Respuesta de itch.io no es JSON válido');
  }

  if (!data || typeof data.url !== 'string' || !data.url.startsWith('https://')) {
    throw new Error('Respuesta de itch.io sin URL válida');
  }

  return {
    url: data.url,
    size: typeof data.size === 'number' ? data.size : null
  };
}

function streamArtifact(artifactKey) {
  return async (req, res) => {
    const artifact = ARTIFACTS[artifactKey];
    if (!artifact) {
      return res.status(404).json({ error: 'Artefacto desconocido' });
    }
    if (!artifact.upload_id || artifact.upload_id <= 0) {
      return res.status(503).json({
        error: `El artefacto '${artifactKey}' no está configurado`
      });
    }

    let signed;
    try {
      signed = await getItchDownloadUrl(artifact.upload_id);
    } catch (err) {
      console.error(`[download:${artifactKey}] Error pidiendo URL a itch.io:`, err.message);
      return res.status(502).json({
        error: 'No se pudo obtener el enlace de descarga desde itch.io'
      });
    }

    let upstream;
    try {
      upstream = await fetch(signed.url, {
        method: 'GET',
        redirect: 'follow'
      });
    } catch (err) {
      console.error(`[download:${artifactKey}] Error conectando al enlace firmado:`, err.message);
      return res.status(502).json({
        error: 'No se pudo conectar con el servidor de descargas'
      });
    }

    if (!upstream.ok || !upstream.body) {
      console.error(`[download:${artifactKey}] Enlace firmado respondió HTTP`, upstream.status);
      return res.status(502).json({
        error: 'El enlace de descarga expiró o no está disponible'
      });
    }

    res.setHeader('Content-Type', artifact.content_type);
    res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const contentLength =
      upstream.headers.get('content-length') ||
      (signed.size ? String(signed.size) : null) ||
      (artifact.size_bytes ? String(artifact.size_bytes) : null);
    if (contentLength) {
      res.setHeader('Content-Length', contentLength);
    }

    const nodeStream = Readable.fromWeb(upstream.body);

    let finished = false;

    nodeStream.on('error', (err) => {
      if (finished) return;
      finished = true;
      console.error(`[download:${artifactKey}] Error en stream:`, err.message);
      if (!res.headersSent) {
        res.status(502).json({ error: 'Error durante la descarga' });
      } else {
        res.destroy(err);
      }
    });

    res.on('close', () => {
      if (!finished) {
        finished = true;
        try { nodeStream.destroy(); } catch {}
      }
    });

    nodeStream.pipe(res);
  };
}

// ==================== Endpoints ====================

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'raxstudios-update-api',
    itch_key_configured: Boolean(ITCH_API_KEY),
    artifacts_configured: {
      apk: ARTIFACTS.apk.upload_id > 0,
      exe: ARTIFACTS.exe.upload_id > 0,
      pck: ARTIFACTS.pck.upload_id > 0
    },
    timestamp: new Date().toISOString()
  });
});

app.get('/version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    version: {
      current: VERSION_CONFIG.current,
      message: VERSION_CONFIG.message,
      platforms: VERSION_CONFIG.platforms
    }
  });
});

app.get('/download/android', downloadLimiter, streamArtifact('apk'));
app.get('/download/pck',     downloadLimiter, streamArtifact('pck'));
app.get('/download/windows', downloadLimiter, streamArtifact('exe'));
app.get('/download/exe',     downloadLimiter, streamArtifact('exe'));

// ==================== Manejo de errores global ====================
app.use((err, req, res, next) => {
  console.error('[error]', err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

// ==================== Arranque ====================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[server] Escuchando en puerto ${PORT}`);
  if (!ITCH_API_KEY) {
    console.warn('[server] ADVERTENCIA: ITCH_API_KEY no está definida');
  }
});
