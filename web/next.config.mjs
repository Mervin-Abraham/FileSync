// A fully static site: `next build` writes plain files to ./out, which GitHub Pages serves.
// BASE_PATH is set by the deploy workflow (/FileSync on GitHub Pages) and left empty for local use.
const basePath = process.env.BASE_PATH ?? "";

export default {
  output: "export",
  basePath,
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: true,
  poweredByHeader: false,
};
