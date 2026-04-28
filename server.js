import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL;

if (!ADMIN_TOKEN) {
  console.error('[ota-backend] ADMIN_TOKEN env var is required — refusing to start.');
  process.exit(1);
}

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BUNDLES_DIR = path.join(ROOT, 'bundles');
const MANIFEST_PATH = path.join(ROOT, 'manifest.json');

await fs.mkdir(BUNDLES_DIR, { recursive: true });

const EMPTY_MANIFEST = {
  version: 0,
  versionIos: 0,
  androidFilename: null,
  iosFilename: null,
};

async function readManifest() {
  try {
    return JSON.parse(await fs.readFile(MANIFEST_PATH, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return { ...EMPTY_MANIFEST };
    throw e;
  }
}

async function writeManifest(m) {
  await fs.writeFile(MANIFEST_PATH, JSON.stringify(m, null, 2));
}

function buildPublicManifest(m, baseUrl) {
  return {
    version: m.version,
    versionIos: m.versionIos,
    downloadAndroidUrl: m.androidFilename ? `${baseUrl}/bundles/${m.androidFilename}` : null,
    downloadIosUrl: m.iosFilename ? `${baseUrl}/bundles/${m.iosFilename}` : null,
  };
}

function resolveBaseUrl(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL.replace(/\/+$/, '');
  // Honor x-forwarded-proto from Render/Railway/Fly's TLS terminator so URLs use https.
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return `${proto}://${host}`;
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

app.get('/health', (_req, res) => res.json({ ok: true, ts: Date.now() }));

// Drop-in path matching the existing ASP.NET endpoint, plus a friendlier alias.
app.get(['/masterai/codepush.aspx', '/manifest'], async (req, res) => {
  const m = await readManifest();
  const out = buildPublicManifest(m, resolveBaseUrl(req));
  // Don't let stale manifests linger — clients call this on every launch.
  res.set('Cache-Control', 'no-store');
  res.json(out);
});

app.use(
  '/bundles',
  express.static(BUNDLES_DIR, {
    fallthrough: false,
    immutable: true,
    maxAge: '1h',
    setHeaders: (res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
    },
  }),
);

const upload = multer({
  storage: multer.diskStorage({
    destination: BUNDLES_DIR,
    filename: (_req, file, cb) => {
      const safe = file.originalname.replace(/[^\w.-]/g, '_');
      cb(null, `tmp-${Date.now()}-${safe}`);
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
});

function authed(req, res, next) {
  const token = (req.header('authorization') || '').replace(/^Bearer\s+/i, '');
  if (token !== ADMIN_TOKEN) return res.status(401).json({ error: 'unauthorized' });
  next();
}

app.post('/admin/release', authed, upload.single('bundle'), async (req, res) => {
  try {
    const { platform } = req.body;
    const version = parseInt(req.body.version, 10);

    if (!['android', 'ios'].includes(platform)) {
      return res.status(400).json({ error: 'platform must be "android" or "ios"' });
    }
    if (!Number.isFinite(version) || version <= 0) {
      return res.status(400).json({ error: 'version must be a positive integer' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'bundle file is required (multipart field "bundle")' });
    }

    const baseName = platform === 'android' ? 'index.android.bundle.zip' : 'main.jsbundle.zip';
    const finalName = `${platform}-v${version}-${baseName}`;
    const finalPath = path.join(BUNDLES_DIR, finalName);
    await fs.rename(req.file.path, finalPath);

    const m = await readManifest();
    const previous = platform === 'android' ? m.androidFilename : m.iosFilename;
    if (platform === 'android') {
      m.version = version;
      m.androidFilename = finalName;
    } else {
      m.versionIos = version;
      m.iosFilename = finalName;
    }
    await writeManifest(m);

    if (previous && previous !== finalName) {
      await fs.unlink(path.join(BUNDLES_DIR, previous)).catch(() => {});
    }

    res.json({ ok: true, platform, version, filename: finalName });
  } catch (e) {
    console.error('[ota-backend] release failed:', e);
    res.status(500).json({ error: 'release failed' });
  }
});

app.get('/admin/manifest', authed, async (_req, res) => {
  res.json(await readManifest());
});

app.listen(PORT, () => {
  console.log(`[ota-backend] listening on :${PORT}`);
});
