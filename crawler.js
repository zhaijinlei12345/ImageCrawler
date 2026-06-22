const http = require('http');
const https = require('https');
const { URL } = require('url');

const PORT = process.env.PORT || 3000;

// ---------- Fetch helpers ----------
function fetchUrl(url, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    const req = proto.get(url, { timeout, headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' } }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function fetchBuffer(url, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    const req = proto.get(url, { timeout, headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode >= 400) { reject(new Error('HTTP ' + res.statusCode)); return; }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

// ---------- Image extraction ----------
function extractImages(html, baseUrl) {
  const base = baseUrl.replace(/\/$/, '');
  const urls = new Set();
  const results = [];

  // <img src="...">
  const imgRegex = /<img[^>]+src=["']([^"']+)["']/gi;
  let m;
  while ((m = imgRegex.exec(html)) !== null) {
    urls.add(resolveUrl(m[1], base));
  }

  // <img srcset="...">
  const srcsetRegex = /<img[^>]+srcset=["']([^"']+)["']/gi;
  while ((m = srcsetRegex.exec(html)) !== null) {
    const parts = m[1].split(',');
    for (const p of parts) {
      const u = p.trim().split(/\s+/)[0];
      if (u) urls.add(resolveUrl(u, base));
    }
  }

  // <source srcset="...">
  const sourceRegex = /<source[^>]+srcset=["']([^"']+)["']/gi;
  while ((m = sourceRegex.exec(html)) !== null) {
    const parts = m[1].split(',');
    for (const p of parts) {
      const u = p.trim().split(/\s+/)[0];
      if (u) urls.add(resolveUrl(u, base));
    }
  }

  // <meta property="og:image" content="...">
  const ogRegex = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/gi;
  while ((m = ogRegex.exec(html)) !== null) {
    urls.add(resolveUrl(m[1], base));
  }

  // CSS background-image: url(...)
  const cssRegex = /background-image:\s*url\(["']?([^"')]+)["']?\)/gi;
  while ((m = cssRegex.exec(html)) !== null) {
    urls.add(resolveUrl(m[1], base));
  }

  // <link rel="preload" as="image" href="...">
  const linkRegex = /<link[^>]+as=["']image["'][^>]+href=["']([^"']+)["']/gi;
  while ((m = linkRegex.exec(html)) !== null) {
    urls.add(resolveUrl(m[1], base));
  }

  for (const u of urls) {
    results.push({ url: u, filename: u.split('/').pop().split('?')[0] || 'image' });
  }
  return results;
}

function resolveUrl(src, base) {
  if (!src || src.startsWith('data:') || src.startsWith('blob:')) return '';
  try {
    return new URL(src, base).href;
  } catch (e) {
    return '';
  }
}

function getMime(buf) {
  if (buf[0] === 0xFF && buf[1] === 0xD8) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49) return 'image/webp';
  if (buf[0] === 0x3C && buf[1] === 0x73) return 'image/svg+xml';
  if (buf[0] === 0x00 && buf[1] === 0x00) return 'image/avif';
  return 'image/unknown';
}

// ---------- HTTP Server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  res.setHeader('Access-Control-Allow-Origin', '*');

  // API: Crawl a page for images
  if (path === '/api/crawl' && req.method === 'GET') {
    const targetUrl = url.searchParams.get('url');
    if (!targetUrl) { res.writeHead(400); res.end(JSON.stringify({ error: 'Missing url' })); return; }

    try {
      const finalUrl = /^https?:\/\//i.test(targetUrl) ? targetUrl : 'https://' + targetUrl;
      console.log('Crawling:', finalUrl);

      const page = await fetchUrl(finalUrl);
      if (page.status >= 400) {
        res.writeHead(400); res.end(JSON.stringify({ error: 'Page returned ' + page.status })); return;
      }

      const images = extractImages(page.data, finalUrl);
      console.log('Found', images.length, 'images');

      // Quick check which images are accessible
      const checked = [];
      for (let i = 0; i < images.length; i++) {
        const img = images[i];
        if (!img.url) continue;
        try {
          const buf = await fetchBuffer(img.url, 5000);
          const mime = getMime(buf);
          if (mime !== 'image/unknown') {
            checked.push({ url: img.url, filename: img.filename, size: buf.length, mime });
          }
        } catch (e) {
          // skip inaccessible images
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ images: checked }));
    } catch (e) {
      console.error('Crawl error:', e.message);
      res.writeHead(500); res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // API: Download an image (proxy to avoid CORS)
  if (path === '/api/image' && req.method === 'GET') {
    const imgUrl = url.searchParams.get('url');
    if (!imgUrl) { res.writeHead(400); res.end('Missing url'); return; }

    try {
      const buf = await fetchBuffer(imgUrl, 10000);
      const mime = getMime(buf);
      if (mime === 'image/unknown') {
        res.writeHead(415); res.end('Unsupported image type');
        return;
      }
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=3600'
      });
      res.end(buf);
    } catch (e) {
      res.writeHead(502); res.end('Failed to fetch image: ' + e.message);
    }
    return;
  }

  // API: Health check
  if (path === '/api/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Static files
  const fs = require('fs');
  const pathModule = require('path');
  let filePath = path === '/' ? '/index.html' : path;
  const fullPath = pathModule.join(__dirname, 'public', filePath);
  const mimeMap = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml'
  };

  if (fs.existsSync(fullPath)) {
    const ext = pathModule.extname(fullPath);
    const content = fs.readFileSync(fullPath);
    res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
    res.end(content);
  } else {
    res.writeHead(404); res.end('Not found');
  }
});

server.listen(PORT, () => {
  console.log('');
  console.log('  Image Crawler - 网页图片提取器');
  console.log('  ' + '-'.repeat(30));
  console.log('  打开浏览器: http://localhost:' + PORT);
  console.log('');
});
