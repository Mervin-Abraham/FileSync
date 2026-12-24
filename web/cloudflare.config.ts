// Where and how the site is published on Cloudflare (static files only, no Worker code).
// Deploy with `npm run deploy` after `npm run build`. See README, "Publishing".
export default {
  worker: {
    name: "filesync-web",
    compatibilityDate: "2026-12-24",
    // A request for a page that does not exist gets out/404.html with a real 404 status.
    assets: { notFoundHandling: "404-page" },
  },
};
