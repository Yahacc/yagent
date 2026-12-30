import { defineConfig, loadEnv } from "vite"

export default defineConfig(({ mode }) => {
  const port = process.env.PORT || loadEnv(mode, process.cwd(), "PORT").PORT || "3000"

  return {
    root: "harness-web",
    build: {
      outDir: "../dist",
      emptyOutDir: true,
    },
    server: {
      proxy: {
        "/api": {
          target: "http://127.0.0.1:" + port,
          changeOrigin: false,
        },
      },
    },
  }
})
