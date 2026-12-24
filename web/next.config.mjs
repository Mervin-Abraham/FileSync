// A fully static site: `next build` writes plain files to ./out, which any static host can serve.
// BASE_PATH is only needed when the site is served from a sub-path (for example /FileSync on GitHub Pages).
// Cloudflare and local use serve it at the root, so it stays empty.
const basePath = process.env.BASE_PATH ?? "";

export default {
  output: "export",
  basePath,
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: true,
  poweredByHeader: false,
};
