/**
 * Verna Developers — Centralized SEO Registry & XML Sitemap Generator
 * Usage: node scripts/seo-sync.js
 * Generates sitemap.xml and seo-config.json from all public HTML pages.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SITE_URL = 'https://www.vernadevelopers.com';

const PRIORITY_MAP = {
  'index.html': { priority: '1.0', changefreq: 'weekly', keyword: 'property consultants in Bengaluru' },
  'about.html': { priority: '0.8', changefreq: 'monthly', keyword: 'about Verna Developers Bengaluru' },
  'services.html': { priority: '0.9', changefreq: 'weekly', keyword: 'property liaison and land conversion services Bengaluru' },
  'departments.html': { priority: '0.9', changefreq: 'weekly', keyword: 'BDA BBMP KIADB BMRDA government approvals Bengaluru' },
  'team.html': { priority: '0.7', changefreq: 'monthly', keyword: 'Verna Developers partners team Bengaluru' },
  'clients.html': { priority: '0.8', changefreq: 'monthly', keyword: 'Verna Developers clients Bengaluru' },
  'contact.html': { priority: '0.8', changefreq: 'monthly', keyword: 'contact property consultant MG Road Bengaluru' }
};

function getMetaContent(html, attr, key) {
  const re1 = new RegExp(`<meta\\s+${attr}=["']${key}["']\\s+content="([^"]*)"`, 'i');
  const re2 = new RegExp(`<meta\\s+${attr}=["']${key}["']\\s+content='([^']*)'`, 'i');
  const re3 = new RegExp(`<meta\\s+content="([^"]*)"\\s+${attr}=["']${key}["']`, 'i');
  const m = html.match(re1) || html.match(re2) || html.match(re3);
  return m ? m[1].trim() : '';
}

function extractMeta(html) {
  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const canonMatch = html.match(/<link\s+rel=["']canonical["']\s+href="([^"]*)"/i)
    || html.match(/<link\s+rel=["']canonical["']\s+href='([^']*)'/i);

  return {
    title: titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '',
    description: getMetaContent(html, 'name', 'description'),
    canonical: canonMatch ? canonMatch[1].trim() : '',
    robots: getMetaContent(html, 'name', 'robots') || 'index, follow',
    ogTitle: getMetaContent(html, 'property', 'og:title'),
    ogDescription: getMetaContent(html, 'property', 'og:description'),
    ogImage: getMetaContent(html, 'property', 'og:image') || `${SITE_URL}/assets/img/og.jpg`
  };
}

function getDefaultsForPage(file) {
  if (PRIORITY_MAP[file]) return PRIORITY_MAP[file];
  if (file.startsWith('service-')) return { priority: '0.8', changefreq: 'monthly', keyword: file.replace('.html', '').replace(/-/g, ' ') + ' Bengaluru' };
  if (file.startsWith('dept-')) return { priority: '0.8', changefreq: 'monthly', keyword: file.replace('dept-', '').replace('.html', '').toUpperCase() + ' approvals Bengaluru' };
  if (file.startsWith('property-')) return { priority: '0.7', changefreq: 'weekly', keyword: file.replace('property-', '').replace('.html', '').replace(/-/g, ' ') + ' property Bengaluru' };
  return { priority: '0.6', changefreq: 'monthly', keyword: '' };
}

function escXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function run() {
  const files = fs.readdirSync(ROOT).filter(f => f.endsWith('.html')).sort();
  const registry = [];
  const sitemapEntries = [];
  const warnings = [];
  const seenTitles = new Map();
  const seenDescs = new Map();

  for (const file of files) {
    const fullPath = path.join(ROOT, file);
    const html = fs.readFileSync(fullPath, 'utf8');
    const stat = fs.statSync(fullPath);
    const lastmod = stat.mtime.toISOString().split('T')[0];
    const meta = extractMeta(html);
    const defaults = getDefaultsForPage(file);
    const isIndexable = !/noindex/i.test(meta.robots) && file !== 'admin.html' && file !== '404.html';
    const loc = meta.canonical || (file === 'index.html' ? `${SITE_URL}/` : `${SITE_URL}/${file}`);

    if (isIndexable) {
      if (meta.title.length < 25 || meta.title.length > 70) {
        warnings.push(`${file}: title length ${meta.title.length} (recommended 30-65)`);
      }
      if (meta.description.length < 70 || meta.description.length > 165) {
        warnings.push(`${file}: description length ${meta.description.length} (recommended 80-160)`);
      }
      if (seenTitles.has(meta.title)) {
        warnings.push(`${file}: duplicate title with ${seenTitles.get(meta.title)}`);
      } else {
        seenTitles.set(meta.title, file);
      }
      if (seenDescs.has(meta.description)) {
        warnings.push(`${file}: duplicate description with ${seenDescs.get(meta.description)}`);
      } else {
        seenDescs.set(meta.description, file);
      }

      sitemapEntries.push({
        loc,
        lastmod,
        changefreq: defaults.changefreq,
        priority: defaults.priority,
        image: meta.ogImage,
        title: meta.title
      });
    }

    registry.push({
      page: file,
      url: loc,
      title: meta.title,
      description: meta.description,
      focusKeyword: defaults.keyword,
      canonical: meta.canonical,
      robots: meta.robots,
      ogTitle: meta.ogTitle,
      ogDescription: meta.ogDescription,
      ogImage: meta.ogImage,
      includeInSitemap: isIndexable,
      lastmod
    });
  }

  const xmlLines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
    '        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">'
  ];
  for (const item of sitemapEntries) {
    xmlLines.push('  <url>');
    xmlLines.push(`    <loc>${escXml(item.loc)}</loc>`);
    xmlLines.push(`    <lastmod>${item.lastmod}</lastmod>`);
    xmlLines.push(`    <changefreq>${item.changefreq}</changefreq>`);
    xmlLines.push(`    <priority>${item.priority}</priority>`);
    if (item.image) {
      xmlLines.push('    <image:image>');
      xmlLines.push(`      <image:loc>${escXml(item.image)}</image:loc>`);
      xmlLines.push(`      <image:title>${escXml(item.title)}</image:title>`);
      xmlLines.push('    </image:image>');
    }
    xmlLines.push('  </url>');
  }
  xmlLines.push('</urlset>', '');

  fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), xmlLines.join('\n'), 'utf8');
  fs.writeFileSync(path.join(ROOT, 'seo-config.json'), JSON.stringify({ generatedAt: new Date().toISOString(), siteUrl: SITE_URL, pages: registry }, null, 2) + '\n', 'utf8');

  console.log(`Generated sitemap.xml (${sitemapEntries.length} URLs) and seo-config.json (${registry.length} pages).`);
  if (warnings.length) {
    console.log('Warnings:\n - ' + warnings.join('\n - '));
  } else {
    console.log('Zero SEO metadata warnings!');
  }
}

run();
