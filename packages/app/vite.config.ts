import { defineConfig } from "vite";

export default defineConfig({
  assetsInclude: ["**/*.wasm"],
  plugins: [
    {
      name: "window-size",
      apply: (_, { command, mode }) => command === "build" && mode === "production",
      generateBundle: {
        order: "post",
        handler(_, bundle) {
          // The fixture and timing pages bundle their own host.
          if (!bundle["index.html"]) return;
          const sizes = { main: 0, results: 0, conversation: 0, notices: 0, styles: 0 };
          // Loaded on demand, each with its own limit.
          const later: Record<string, "results" | "conversation" | "notices"> = {
            results: "results",
            conversation: "conversation",
            "THIRD-PARTY-NOTICES": "notices",
          };
          for (const file of Object.values(bundle)) {
            if (file.type === "chunk") {
              const code = file.code.replace(/data:application\/wasm;base64,[\w+/=]+/, "");
              sizes[later[file.name] ?? "main"] += Buffer.byteLength(code);
            } else if (file.fileName.endsWith(".css")) {
              sizes[file.fileName.startsWith("assets/conversation-") ? "conversation" : "styles"] +=
                Buffer.byteLength(file.source);
            }
          }
          const limits = {
            main: 400_000,
            results: 480_000,
            conversation: 34_000,
            notices: 40_000,
            styles: 245_000,
          };
          for (const key of ["main", "results", "conversation", "notices", "styles"] as const) {
            if (sizes[key] > limits[key])
              this.error(`${key} is ${sizes[key]} bytes. The limit is ${limits[key]} bytes.`);
          }
        },
      },
    },
  ],
});
