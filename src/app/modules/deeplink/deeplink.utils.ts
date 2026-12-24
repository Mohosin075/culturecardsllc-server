import crypto from 'crypto'

export interface IOpenGraphOptions {
  title: string
  description: string
  image: string
  pageUrl: string
  deepLink: string
  /** The same thing on the website, for people without the app. */
  webUrl: string
  buttonText: string
  isAvatar?: boolean
}

/** The website people without the app are sent to. */
export const WEB_BASE_URL = (process.env.WEB_APP_URL || 'https://www.areisco.com').replace(/\/$/, '')

/** Titles and descriptions are written by users; keep them text, never markup. */
const escapeHtml = (value: string): string =>
  String(value ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  )

const OPEN_SCRIPT = `
    // Try the app. If nothing took over the screen, open the website instead.
    var web = document.getElementById("web").href;
    var timer = setTimeout(function () { if (!document.hidden) window.location.replace(web); }, 1800);
    document.addEventListener("visibilitychange", function () { if (document.hidden) clearTimeout(timer); });
    window.addEventListener("pagehide", function () { clearTimeout(timer); });
    window.location.href = document.querySelector(".btn").href;
`

/**
 * The site-wide policy blocks inline scripts, so this page allows its own one
 * by hash (and nothing else).
 */
export const SHARE_PAGE_CSP = [
  "default-src 'none'",
  `script-src 'sha256-${crypto.createHash('sha256').update(OPEN_SCRIPT).digest('base64')}'`,
  "style-src 'unsafe-inline'",
  'img-src https: http: data:',
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

export const generateOpenGraphHtml = (options: IOpenGraphOptions): string => {
  const title = escapeHtml(options.title)
  const description = escapeHtml(options.description)
  const image = escapeHtml(options.image)
  const pageUrl = escapeHtml(options.pageUrl)
  const deepLink = escapeHtml(options.deepLink)
  const webUrl = escapeHtml(options.webUrl)
  const { buttonText, isAvatar = false } = options

  const imageStyle = isAvatar
    ? 'width: 120px; height: 120px; border-radius: 60px; margin-bottom: 16px; object-fit: cover;'
    : 'max-width: 100%; border-radius: 12px; margin-bottom: 16px; object-fit: cover; max-height: 300px;'

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <meta property="og:type" content="${isAvatar ? 'profile' : 'website'}" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${description}" />
  <meta property="og:image" content="${image}" />
  <meta property="og:url" content="${pageUrl}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${title}" />
  <meta name="twitter:description" content="${description}" />
  <meta name="twitter:image" content="${image}" />
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; text-align: center; padding: 40px 20px; background: #0f172a; color: #fff; margin: 0; }
    .card { max-width: 400px; margin: 0 auto; background: #1e293b; padding: 24px; border-radius: 16px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); }
    img { ${imageStyle} }
    h2 { font-size: 1.25rem; margin: 8px 0; color: #f8fafc; }
    p { font-size: 0.95rem; color: #94a3b8; line-height: 1.5; margin-bottom: 16px; }
    .btn { display: inline-block; padding: 12px 24px; background: #6366f1; color: #fff; font-weight: bold; text-decoration: none; border-radius: 8px; font-size: 0.95rem; transition: background 0.2s; }
    .btn:hover { background: #4f46e5; }
  </style>
</head>
<body>
  <div class="card">
    <img src="${image}" alt="${title}" />
    <h2>${title}</h2>
    <p>${description}</p>
    <a href="${deepLink}" class="btn">${buttonText}</a>
    <p style="margin: 16px 0 0"><a href="${webUrl}" id="web" style="color: #a5b4fc">Continue in the browser</a></p>
  </div>
  <script>${OPEN_SCRIPT}</script>
</body>
</html>`
}
