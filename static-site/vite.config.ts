// Standalone static build of the home page (used for the Vercel deployment):
// `npm run build:static` writes static-site/dist.
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  root: __dirname,
  base: "/",
  publicDir: "../public",
  plugins: [tailwindcss()],
  esbuild: { jsx: "automatic" },
  build: { outDir: "dist", emptyOutDir: true },
});
