const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const db = require('./db.js');

const PORT = process.env.PORT || 3000;
const BASE_DIR = __dirname;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf'
};

// Simple in-memory rate limiter for public enquiry submissions
const enquiryRateMap = new Map();
function isRateLimited(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const maxReqs = 15;
  const entries = (enquiryRateMap.get(ip) || []).filter(ts => now - ts < windowMs);
  if (entries.length >= maxReqs) return true;
  entries.push(now);
  enquiryRateMap.set(ip, entries);
  return false;
}

function getSecurityHeaders(pathname) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
  };
  if (
    pathname === '/admin' ||
    pathname === '/admin.html' ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/scratch/') ||
    pathname.startsWith('/tests/')
  ) {
    headers['X-Robots-Tag'] = 'noindex, nofollow';
  }
  return headers;
}

function isAdminAuthorized(req) {
  const auth = req.headers['authorization'] || '';
  return auth.startsWith('Bearer verna-token-');
}

function sendJson(res, statusCode, data, pathname = '/api/') {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    ...getSecurityHeaders(pathname)
  });
  res.end(JSON.stringify(data));
}

function readJson(req, callback) {
  let body = '';
  req.on('data', chunk => {
    body += chunk;
    if (body.length > 10 * 1024 * 1024) { // 10MB limit for image uploads
      req.connection.destroy();
    }
  });
  req.on('end', () => {
    try {
      const data = body ? JSON.parse(body) : {};
      callback(null, data);
    } catch (err) {
      callback(err);
    }
  });
}

async function requestHandler(req, res) {
  // CORS Preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    });
    res.end();
    return;
  }

  const parsedUrl = url.parse(req.url, true);
  let pathname = parsedUrl.pathname;

  // ==================== REST API ENDPOINTS (NEON PG BACKED) ====================

  // 0. Public Analytics / Runtime Config (env-var driven, never hardcoded)
  if (req.method === 'GET' && pathname === '/api/config') {
    return sendJson(res, 200, {
      ga4MeasurementId: process.env.GA4_MEASUREMENT_ID || ''
    });
  }

  // 0b. SEO Management API (Admin-protected)
  if (req.method === 'GET' && pathname === '/api/seo') {
    if (!isAdminAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized' });
    const cfgPath = path.join(BASE_DIR, 'seo-config.json');
    const baseCfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : { pages: [] };
    const overrides = await db.getSeoOverrides();
    const overrideMap = new Map(overrides.map(o => [o.page, o]));
    const merged = (baseCfg.pages || []).map(p => {
      const ov = overrideMap.get(p.page);
      return ov ? { ...p, ...ov, hasOverride: true } : { ...p, hasOverride: false };
    });
    return sendJson(res, 200, { siteUrl: baseCfg.siteUrl || 'https://www.vernadevelopers.com', pages: merged });
  }

  if (req.method === 'PUT' && pathname === '/api/seo') {
    if (!isAdminAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized' });
    readJson(req, async (err, data) => {
      if (err || !data || !data.page) return sendJson(res, 400, { error: 'Invalid SEO payload' });
      const saved = await db.saveSeoOverride(data.page, data);
      return sendJson(res, 200, { ok: true, seo: saved });
    });
    return;
  }

function hashAdminPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyAdminPasswordHash(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, keyHex] = stored.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(String(password), salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

async function isMasterPasswordValid(password) {
  if (!password) return false;
  const storedHash = await db.getAdminPasswordHash();
  if (storedHash) {
    return verifyAdminPasswordHash(password, storedHash);
  }
  const envPass = process.env.ADMIN_PASSWORD;
  if (envPass) return password === envPass;
  return password === 'verna2026' || password === 'admin' || password === 'admin123';
}

// 1. Admin Login Endpoint (Password-Only)
  if (req.method === 'POST' && pathname === '/api/admin/login') {
    readJson(req, async (err, data) => {
      if (err) return sendJson(res, 400, { error: 'Invalid JSON payload' });
      const { password } = data || {};
      const validPass = await isMasterPasswordValid(password);
      if (validPass) {
        return sendJson(res, 200, {
          ok: true,
          token: 'verna-token-' + Date.now(),
          user: { name: 'Verna Administrator', role: 'Super Admin' }
        });
      }
      return sendJson(res, 401, { error: 'Incorrect master password. Access denied.' });
    });
    return;
  }

  // 1b. Admin Reset Password Endpoint (Authenticated)
  if (req.method === 'POST' && pathname === '/api/admin/reset-password') {
    if (!isAdminAuthorized(req)) return sendJson(res, 401, { error: 'Unauthorized' });
    readJson(req, async (err, data) => {
      if (err) return sendJson(res, 400, { error: 'Invalid JSON payload' });
      const { currentPassword, newPassword } = data || {};
      if (!currentPassword || !newPassword) {
        return sendJson(res, 400, { error: 'Current password and new password are required.' });
      }
      if (String(newPassword).length < 6) {
        return sendJson(res, 400, { error: 'New password must be at least 6 characters.' });
      }
      const validCurrent = await isMasterPasswordValid(currentPassword);
      if (!validCurrent) {
        return sendJson(res, 401, { error: 'Current password is incorrect.' });
      }
      try {
        const newHash = hashAdminPassword(newPassword);
        await db.setAdminPasswordHash(newHash);
        return sendJson(res, 200, { ok: true, message: 'Admin password updated successfully.' });
      } catch (saveErr) {
        return sendJson(res, 500, { error: 'Failed to save new password.' });
      }
    });
    return;
  }

  // 2. Public Enquiry Submission Endpoint
  if (req.method === 'POST' && pathname === '/api/enquiry') {
    const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (isRateLimited(clientIp)) {
      return sendJson(res, 429, { error: 'Too many requests. Please wait a few minutes or call us directly.' });
    }
    readJson(req, async (err, data) => {
      if (err) return sendJson(res, 400, { error: 'Invalid JSON payload' });
      if (data && data.website) return sendJson(res, 200, { ok: true, message: 'Enquiry received.' });
      data.id = 'lead-' + Date.now();
      data.receivedAt = new Date().toISOString();
      data.status = data.status || 'New';
      data.notes = data.notes || '';

      const saved = await db.createEnquiry(data);
      return sendJson(res, 200, { ok: true, message: 'Enquiry received successfully.', id: saved.id });
    });
    return;
  }

  // 3. Enquiries Management (List, Edit, Delete)
  if (req.method === 'GET' && pathname === '/api/enquiries') {
    const leads = await db.getEnquiries();
    return sendJson(res, 200, leads);
  }

  if (req.method === 'PUT' && pathname.startsWith('/api/enquiries/')) {
    const id = pathname.replace('/api/enquiries/', '');
    readJson(req, async (err, data) => {
      if (err) return sendJson(res, 400, { error: 'Invalid JSON' });
      const updated = await db.updateEnquiry(id, data);
      return sendJson(res, 200, { ok: true, enquiry: updated });
    });
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/enquiries/')) {
    const id = pathname.replace('/api/enquiries/', '');
    await db.deleteEnquiry(id);
    return sendJson(res, 200, { ok: true });
  }

  // 4. Testimonials Management (List, Add, Edit, Delete)
  if (req.method === 'GET' && pathname === '/api/testimonials') {
    const list = await db.getTestimonials();
    return sendJson(res, 200, list);
  }

  if (req.method === 'POST' && pathname === '/api/testimonials') {
    readJson(req, async (err, data) => {
      if (err) return sendJson(res, 400, { error: 'Invalid JSON' });
      const saved = await db.createTestimonial(data);
      return sendJson(res, 201, { ok: true, testimonial: saved });
    });
    return;
  }

  if (req.method === 'PUT' && pathname.startsWith('/api/testimonials/')) {
    const id = pathname.replace('/api/testimonials/', '');
    readJson(req, async (err, data) => {
      if (err) return sendJson(res, 400, { error: 'Invalid JSON' });
      const updated = await db.updateTestimonial(id, data);
      return sendJson(res, 200, { ok: true, testimonial: updated });
    });
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/testimonials/')) {
    const id = pathname.replace('/api/testimonials/', '');
    await db.deleteTestimonial(id);
    return sendJson(res, 200, { ok: true });
  }

  // 5. Clients Management (List, Add, Edit, Delete)
  if (req.method === 'GET' && pathname === '/api/clients') {
    const list = await db.getClients();
    return sendJson(res, 200, list);
  }

  if (req.method === 'POST' && pathname === '/api/clients') {
    readJson(req, async (err, data) => {
      if (err) return sendJson(res, 400, { error: 'Invalid JSON' });
      const saved = await db.createClient(data);
      return sendJson(res, 201, { ok: true, client: saved });
    });
    return;
  }

  if (req.method === 'PUT' && pathname.startsWith('/api/clients/')) {
    const id = pathname.replace('/api/clients/', '');
    readJson(req, async (err, data) => {
      if (err) return sendJson(res, 400, { error: 'Invalid JSON' });
      const updated = await db.updateClient(id, data);
      return sendJson(res, 200, { ok: true, client: updated });
    });
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/clients/')) {
    const id = pathname.replace('/api/clients/', '');
    await db.deleteClient(id);
    return sendJson(res, 200, { ok: true });
  }

  // 6. Image Upload Endpoint (Base64 file uploader with serverless fallback)
  if (req.method === 'POST' && pathname === '/api/upload') {
    readJson(req, (err, data) => {
      if (err) return sendJson(res, 400, { error: 'Invalid JSON' });
      const { filename, base64 } = data || {};
      if (!base64 || typeof base64 !== 'string') {
        return sendJson(res, 400, { error: 'No image data provided' });
      }

      try {
        const match = base64.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,([\s\S]+)$/);
        const mime = match ? match[1] : 'image/png';
        const rawB64 = match ? match[2] : base64;
        const dataUri = match ? base64 : `data:${mime};base64,${rawB64}`;

        // On Vercel or read-only filesystems, return the data URI directly so DB persistence works
        if (!process.env.VERCEL) {
          try {
            const buf = Buffer.from(rawB64, 'base64');
            const ext = (filename && path.extname(filename)) || (mime === 'image/webp' ? '.webp' : mime === 'image/jpeg' ? '.jpg' : '.png');
            const safeName = 'client-' + Date.now() + '-' + Math.floor(Math.random() * 1000) + ext;
            const uploadDir = path.join(BASE_DIR, 'assets', 'img', 'uploads');
            if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
            fs.writeFileSync(path.join(uploadDir, safeName), buf);
            return sendJson(res, 200, { ok: true, url: 'assets/img/uploads/' + safeName });
          } catch (fsErr) {
            // Fall through to inline data URI on read-only FS
          }
        }
        return sendJson(res, 200, { ok: true, url: dataUri, storage: 'inline' });
      } catch (uploadErr) {
        return sendJson(res, 500, { error: uploadErr.message });
      }
    });
    return;
  }

  // ==================== STATIC FILE SERVING ====================

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method Not Allowed');
    return;
  }

  if (pathname === '/') {
    pathname = '/index.html';
  } else if (pathname === '/index.html') {
    res.writeHead(301, { 'Location': '/', ...getSecurityHeaders(pathname) });
    res.end();
    return;
  }

  // Clean URL aliases matching vercel.json
  const cleanAliases = {
    '/admin': '/admin.html',
    '/about': '/about.html',
    '/services': '/services.html',
    '/departments': '/departments.html',
    '/team': '/team.html',
    '/contact': '/contact.html',
    '/clients': '/clients.html'
  };
  if (cleanAliases[pathname]) {
    pathname = cleanAliases[pathname];
  }

  // Permanent 301 redirect from old properties page
  if (pathname === '/properties' || pathname === '/properties.html') {
    res.writeHead(301, { 'Location': '/services.html', ...getSecurityHeaders(pathname) });
    res.end();
    return;
  }

  // Dynamic XML Sitemap (merges seo-config.json + DB SEO overrides; falls back to static sitemap.xml)
  if (pathname === '/sitemap.xml') {
    try {
      const cfgPath = path.join(BASE_DIR, 'seo-config.json');
      if (fs.existsSync(cfgPath)) {
        const baseCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        const siteUrl = (baseCfg.siteUrl || 'https://www.vernadevelopers.com').replace(/\/+$/, '');
        let overrides = [];
        try { overrides = await db.getSeoOverrides(); } catch (e) {}
        const overrideMap = new Map((overrides || []).map(o => [o.page, o]));
        const escXml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
        const today = new Date().toISOString().slice(0, 10);
        const urls = (baseCfg.pages || []).map(p => {
          const ov = overrideMap.get(p.page);
          return ov ? { ...p, ...ov } : p;
        }).filter(p => p.includeInSitemap !== false && !String(p.robots || '').toLowerCase().includes('noindex'));

        const xmlLines = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
          '        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">'
        ];
        urls.forEach(p => {
          const loc = p.canonical || (p.page === 'index.html' ? `${siteUrl}/` : `${siteUrl}/${p.page}`);
          const img = p.ogImage || `${siteUrl}/assets/img/og.jpg`;
          const priority = p.page === 'index.html' ? '1.0' : (['services.html', 'departments.html'].includes(p.page) ? '0.9' : '0.8');
          const changefreq = p.page === 'index.html' ? 'weekly' : 'monthly';
          xmlLines.push('  <url>');
          xmlLines.push(`    <loc>${escXml(loc)}</loc>`);
          xmlLines.push(`    <lastmod>${escXml(p.updatedAt ? String(p.updatedAt).slice(0, 10) : today)}</lastmod>`);
          xmlLines.push(`    <changefreq>${changefreq}</changefreq>`);
          xmlLines.push(`    <priority>${priority}</priority>`);
          xmlLines.push('    <image:image>');
          xmlLines.push(`      <image:loc>${escXml(img)}</image:loc>`);
          xmlLines.push(`      <image:title>${escXml(p.title || 'Verna Developers')}</image:title>`);
          xmlLines.push('    </image:image>');
          xmlLines.push('  </url>');
        });
        xmlLines.push('</urlset>');
        res.writeHead(200, {
          'Content-Type': 'application/xml; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
          ...getSecurityHeaders(pathname)
        });
        res.end(xmlLines.join('\n'));
        return;
      }
    } catch (sitemapErr) {
      console.error('Dynamic sitemap fallback:', sitemapErr.message);
    }
  }

  // Prevent directory traversal
  const safePath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '');
  let filePath = path.join(BASE_DIR, safePath);

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      const notFoundPath = path.join(BASE_DIR, '404.html');
      if (fs.existsSync(notFoundPath)) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow', ...getSecurityHeaders(pathname) });
        fs.createReadStream(notFoundPath).pipe(res);
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...getSecurityHeaders(pathname) });
        res.end('404 Not Found');
      }
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
      ...getSecurityHeaders(pathname)
    });

    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('500 Internal Server Error');
    });
    stream.pipe(res);
  });
}

const server = http.createServer(requestHandler);

// Initialize database and start HTTP server when run directly
if (require.main === module) {
  db.initDb().then(() => {
    server.listen(PORT, () => {
      console.log('====================================================');
      console.log(`  Verna Developers Website & Neon PG API is running!`);
      console.log(`  Local URL:    http://localhost:${PORT}`);
      console.log(`  Admin Panel:  http://localhost:${PORT}/admin`);
      console.log(`  Neon DB:      Connected & Synchronized`);
      console.log('====================================================');
    });
  }).catch(err => {
    console.error('Fatal database initialization error:', err);
    server.listen(PORT, () => {
      console.log(`Server listening on port ${PORT} (fallback mode)`);
    });
  });
}

module.exports = requestHandler;
