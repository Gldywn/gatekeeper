# Gatekeeper for Beekeeper Studio 1.3.1

The released build of the Gatekeeper plugin for Beekeeper Studio, version 1.3.1: the files of
`gatekeeper-1.3.1.zip` from the
[v1.3.1 release](https://github.com/Gldywn/gatekeeper/releases/tag/v1.3.1), without its
`LICENSE` and `README.md`. `SHA256SUMS` lists their digests.

## Install

Install Gatekeeper from Beekeeper Studio's plugin manager, as the
[install guide](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md#1-the-plugin)
describes. To install it by hand, copy this folder into Beekeeper's plugins folder under the
name `gatekeeper`, so that `manifest.json` sits directly in `gatekeeper/`, then restart
Beekeeper.

The plugin works with the MCP server and the agent skills of the same version:

```bash
npx -y --allow-scripts=better-sqlite3 @gldywn/gatekeeper-mcp-server@1.3.1
npx skills add https://github.com/Gldywn/gatekeeper/tree/v1.3.1
```

Register the server with your agent and pair the plugin once, as the
[install guide](https://github.com/Gldywn/gatekeeper/blob/v1.3.1/docs/INSTALL.md) describes.

## Changing these files

Do not. CI checks them against `SHA256SUMS`.
