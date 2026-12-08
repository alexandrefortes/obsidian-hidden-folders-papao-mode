# Hidden Folders Papão Mode

Hidden Folders Papão Mode brings selected hidden folders at the root of an Obsidian vault into the file explorer, Search and Bases. For example, you can edit `.agents/skills/SKILL.md` in Obsidian while keeping the same path for your other tools.

This MIT-licensed fork of **Hidden Folders Access by Sébastien Dubois** starts from upstream 2.2.1. [Original plugin](https://community.obsidian.md/plugins/hidden-folders-access) · [Upstream source](https://github.com/dsebastien/obsidian-hidden-folders-access)

## What changed

- Files need a real extension to enter the index. `.env` and other files without an extension stay out. The plugin still traverses directories without an extension. An empty extension list accepts any file **with** an extension.
- Turning off a folder queues removal after any active indexing. Disabling the plugin stops new indexing and clears its entries and filesystem watchers after pending updates settle.
- The Obsidian plugin ID is `hidden-folders-papao-mode`. Choose the folders to index in the fork's own settings. If switching from the original, disable it first so one plugin manages each folder.

## Build and install

Requires **Obsidian Desktop 1.13.0 or newer**.

```sh
bun install --frozen-lockfile
bun run build
```

1. Copy `main.js`, `manifest.json`, and `styles.css` from `dist/` to `<Vault>/.obsidian/plugins/hidden-folders-papao-mode/`.
2. Reload Obsidian and enable **Hidden Folders Papão Mode** in **Community plugins**.
3. Open the plugin's settings and enable a folder such as `.agents`. To index only Markdown, enter `md` under **Allowed extensions** and save.

The plugin indexes files locally. Files it exposes are available to other plugins through the vault API. [Settings](docs/configuration.md) · [Usage](docs/usage.md) · [Development](DEVELOPMENT.md)
