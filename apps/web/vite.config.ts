import { defineConfig } from "vite";

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:4318",
      "/etapi": "http://127.0.0.1:4318",
    },
  },
  build: {
    target: "es2022",
    rolldownOptions: {
      output: {
        // Keep React in the shell. Bundle ProseMirror with its dependencies to
        // avoid initialization cycles between the editor and the feature chunk.
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            {
              name: "react-vendor",
              test: /node_modules\/(?:react|react-dom|scheduler|use-sync-external-store)\//,
              priority: 10,
            },
            {
              name: "editor",
              test: /node_modules\/(?:@tiptap\/|prosemirror-[^/]+\/)/,
              includeDependenciesRecursively: true,
            },
            { name: "math", test: /node_modules\/katex\// },
            { name: "tanstack", test: /node_modules\/@tanstack\// },
            { name: "icons", test: /node_modules\/lucide-react\// },
          ],
        },
      },
    },
  },
});
