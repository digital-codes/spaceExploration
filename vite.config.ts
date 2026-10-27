import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import path from 'path'

// https://vite.dev/config/
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        force2dTest: path.resolve(__dirname, 'force2d-test.html'),
        force2dDatapipes: path.resolve(__dirname, 'force2d-datapipes.html'),
      },
    },
  },
})
