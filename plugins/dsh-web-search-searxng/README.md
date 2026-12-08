# dsh-web-search-searxng

A DeepSeek Harness bundle that points the `web_search` tool at your own [SearXNG](https://docs.searxng.org/) instance instead of a paid search API.

It registers a `searxng` provider on the web service (`ctx.web`), and its bundle patch sets the `web` row's `searchProvider` to it. `web_fetch` is untouched (`fetchProvider: http`, as shipped).

## Install

`install.ps1` of the repository installs it with the other EFAI plugins. By hand, into the profile the Desktop app boots (the stock app boots `desktop`):

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add <path to this folder>
```

While Desktop is running, the Plugin Manager (Settings > Plugins) takes the same folder path and applies it without a restart. Remove it with `... plugin --profile desktop remove dsh-web-search-searxng`.

pnpm prints a warning that the linked package "will not resolve the peer dependencies". That is expected: `@deepseek-ai/cordis`, `@deepseek-ai/dsh-web` and `@deepseek-ai/schemastery` come from the running installation.

Tests: `node scripts/test-searxng.mjs` from the repository root (needs the upstream checkout from `scripts/build.ps1`).
## Configure

`cordis.patch.yml` carries the endpoint:

```yaml
- insert:
    - id: web-search-searxng
      name: dsh-web-search-searxng
      config:
        baseURL: https://search.reggilion.com
```

| Field | Default | Meaning |
|---|---|---|
| `baseURL` | required | Instance root; `/search` is appended. A path prefix is kept. |
| `timeoutMs` | `15000` | Per-search time limit. |
| `categories` | instance default | SearXNG `categories`, comma separated. |
| `engines` | instance default | SearXNG `engines`, comma separated. |
| `language` | instance default | SearXNG `language`, such as `en` or `all`. |
| `safesearch` | instance default | `0`, `1` or `2`. |

To change a field without editing the package, restate the whole row in your profile's `cordis.patch.yml` (a patch replaces a row's config as a whole): `{ id: web-search-searxng, config: { baseURL: ..., language: en } }`.

The instance must allow the JSON format (`search.formats: [html, json]` in its `settings.yml`); otherwise SearXNG answers HTTP 403 and the tool reports that.

## Behavior

- Each result becomes a source: `title`, `url`, `snippet` (SearXNG `content`) and `publishedAt`. Entries without an http(s) URL are dropped; repeated URLs keep the first.
- SearXNG's instant `answers`, when present, become the result text.
- The instance has no result-count parameter, so every result is returned and the web service cuts to the tool's limit.
- When nothing comes back and engines are reported unresponsive (for example `duckduckgo (CAPTCHA)`), the search fails with those names instead of reading as "no results".
- Redirects fail rather than being followed. A timeout is a provider error; cancelling the tool call is `WEB_ABORTED`.

## Develop

```sh
pnpm install      # links the harness checkout under ../../deepseek-kernel-harness (devDependencies)
pnpm test         # node --test
pnpm typecheck    # tsc --checkJs
```

The package is plain ESM JavaScript, so there is no build step and an edit takes effect on the next launch.
