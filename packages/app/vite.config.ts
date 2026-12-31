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
          const sizes = { main: 0, results: 0, conversation: 0, schema: 0, styles: 0 };
          for (const file of Object.values(bundle)) {
            // The licenses load only when a person opens them.
            if (file.name === "THIRD-PARTY-NOTICES") continue;
            if (file.type === "chunk") {
              const code = file.code.replace(/data:application\/wasm;base64,[\w+/=]+/, "");
              sizes[
                file.name === "results" || file.name === "conversation" || file.name === "schema"
                  ? file.name
                  : "main"
              ] += Buffer.byteLength(code);
            } else if (file.fileName.endsWith(".css")) {
              sizes[
                file.fileName.startsWith("assets/conversation-")
                  ? "conversation"
                  : file.fileName.startsWith("assets/schema-")
                    ? "schema"
                    : "styles"
              ] += Buffer.byteLength(file.source);
            }
          }
          const limits = {
            main: 418_000,
            results: 480_000,
            conversation: 53_000,
            schema: 33_000,
            styles: 248_000,
          };
          for (const key of ["main", "results", "conversation", "schema", "styles"] as const) {
            if (sizes[key] > limits[key])
              this.error(`${key} is ${sizes[key]} bytes. The limit is ${limits[key]} bytes.`);
          }
        },
      },
    },
  ],
});
