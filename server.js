const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const shapefile = require('shapefile');

// Load .env before requiring ./ee-init (works on Node 20.12+/22+ without extra deps)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envPath);
}

const {
  getAuthUrl,
  exchangeCodeForTokens,
  hasRefreshToken
} = require('./ee-init');
const ndviRouter = require('./routes/ndvi');

const app = express();
const port = Number(process.env.PORT) || 3000;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // 50 MB
});

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Frontend vendor assets from node_modules
app.use('/vendor/leaflet', express.static(path.join(__dirname, 'node_modules/leaflet')));
app.use('/vendor/leaflet-draw', express.static(path.join(__dirname, 'node_modules/leaflet-draw')));
app.use('/vendor/chart.js', express.static(path.join(__dirname, 'node_modules/chart.js')));

app.get('/api/status', (req, res) => {
  const configured = typeof hasRefreshToken === 'function' ? hasRefreshToken() : false;
  res.json({
    ok: true,
    connected: configured,
    mode: configured ? 'oauth-ready' : 'ui-preview'
  });
});

// One-time backend OAuth seeding routes (no login box in index.html)
app.get('/auth/gee', (req, res) => {
  try {
    return res.redirect(getAuthUrl());
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get('/auth/gee/callback', async (req, res) => {
  const { code, error } = req.query;
  if (error) {
    return res.status(400).send(`OAuth error: ${error}`);
  }
  if (!code) {
    return res.status(400).send('Missing OAuth authorization code.');
  }

  try {
    await exchangeCodeForTokens(String(code));
    return res.send(
      'Earth Engine OAuth token saved. You can close this tab and click "Compute NDVI for All Polygons".'
    );
  } catch (err) {
    console.error('OAuth callback failed:', err);
    return res.status(500).send(`Token exchange failed: ${err.message}`);
  }
});

function stripBaseName(entryName) {
  const normalized = entryName.replace(/\\/g, '/');
  const base = path.basename(normalized);
  return base.slice(0, base.length - path.extname(base).length).toLowerCase();
}

app.post('/api/parse-shapefile', upload.single('zip'), async (req, res) => {
  try {
    if (!req.file?.buffer) {
      return res.status(400).json({ error: 'Missing uploaded .zip file under field "zip".' });
    }

    const zip = new AdmZip(req.file.buffer);
    const entries = zip.getEntries().filter((e) => {
      if (e.isDirectory) return false;
      const name = e.entryName.replace(/\\/g, '/');
      const base = path.basename(name);
      return !name.startsWith('__MACOSX/') && !base.startsWith('._');
    });

    const shpEntries = entries.filter((e) => e.entryName.toLowerCase().endsWith('.shp'));
    if (!shpEntries.length) {
      return res.status(400).json({ error: 'No .shp file found inside the .zip archive.' });
    }

    const dbfByBase = new Map();
    for (const entry of entries) {
      if (entry.entryName.toLowerCase().endsWith('.dbf')) {
        dbfByBase.set(stripBaseName(entry.entryName), entry);
      }
    }

    const features = [];
    for (const shpEntry of shpEntries) {
      const dbfEntry = dbfByBase.get(stripBaseName(shpEntry.entryName));
      const source = await shapefile.open(
        shpEntry.getData(),
        dbfEntry ? dbfEntry.getData() : undefined
      );

      for (;;) {
        const next = await source.read();
        if (next.done) break;
        if (next.value) features.push(next.value);
      }
    }

    return res.json({ type: 'FeatureCollection', features });
  } catch (err) {
    console.error('Shapefile zip parse error:', err);
    return res.status(400).json({ error: err?.message || 'Unable to parse zipped shapefile.' });
  }
});

app.use('/api', ndviRouter);

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Keep API errors in JSON format for readJsonSafe()
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  if (res.headersSent) return next(err);
  const status = Number(err?.status) || 500;
  return res.status(status).json({ error: err?.message || 'Internal server error' });
});

app.listen(port, () => {
  console.log(`Listening on http://localhost:${port}`);
});
