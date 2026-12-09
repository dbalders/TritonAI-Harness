// Agent pages open without a click, and an agent that read private content can be steered into
// writing one. Page scripts and the previewed folder's own files load, but no web request or form
// post may name another host. WebRTC is not covered: Chromium ignores the CSP webrtc directive.
// Only CDNs with fixed or curated content: anyone can publish to jsDelivr and unpkg and watch the hits.
const LIBRARY_HOSTS = [
  "https://cdnjs.cloudflare.com",
  "https://cdn.tailwindcss.com",
  "https://code.jquery.com",
].join(" ");

export const HTML_PAGE_RESOURCE_POLICY = [
  "default-src 'none'",
  `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${LIBRARY_HOSTS}`,
  `style-src 'self' 'unsafe-inline' ${LIBRARY_HOSTS} https://fonts.googleapis.com`,
  `font-src 'self' data: ${LIBRARY_HOSTS} https://fonts.gstatic.com`,
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src data: blob:",
  "worker-src blob:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");
