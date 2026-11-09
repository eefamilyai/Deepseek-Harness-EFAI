---
description: "The site tool: publish static web pages the agent builds at https://<name>.<zone> through Cloudflare Pages and deSEC DNS."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-sites

## Summary

Gives the agent a `site` tool that publishes a folder of HTML, CSS, and JavaScript at `https://<name>.dshai.reggilion.com` and returns the address. It suits whatever is better seen than read: illustrations and animations, slide decks, interactive explainers, charts, diagrams, reports, prototypes, and small games. The kernel has the same abilities as Python helpers (`site_publish`, `site_starter`, `site_status`, `site_list`, `site_remove`, `site_wait_https`), and the `dshai-sites` skill tells the agent when and how to use them.

## Table of Contents

- [Use this package](#use-this-package)
- [How a site is served](#how-a-site-is-served)
- [The `site` tool](#the-site-tool)
- [Kernel helpers](#kernel-helpers)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## Use this package

`packages/bundle/efai-base` mounts it:

```yaml
- id: tool-sites
  name: '@deepseek-ai/dsh-tool-sites'
```

| Setting | Default | Meaning |
|---|---|---|
| `zone` | `dshai.reggilion.com` | The deSEC zone; each site is `<name>.<zone>`. |
| `tokenEnv` | `DESEC_TOKEN` | The environment variable holding the deSEC API token for the zone. |
| `cloudflareTokenEnv` | `CLOUDFLARE_PAGES_TOKEN` | The environment variable holding a Cloudflare API token with Account > Cloudflare Pages > Edit. |
| `accountId` | empty | The Cloudflare account that owns the Pages projects; empty reads `CLOUDFLARE_ACCOUNT_ID`, then uses the token's only account. |
| `projectPrefix` | `dshai-` | Prefix of every site's Pages project name. |
| `ttl` | `900` | TTL of each CNAME record, in seconds (the zone's minimum). |
| `noindex` | `true` | Give a site without its own `robots.txt` one that keeps search engines out. |

Credentials are read at the first call, not at start-up. Both tokens come from the configured environment variables. On Windows the user's stored environment is also read, so a variable set after the Host started works. The Cloudflare token needs only **Account > Cloudflare Pages > Edit**; it does not need any zone permission, because the DNS lives at deSEC.

<a id="how-a-site-is-served"></a>
## How a site is served

Each site is a Cloudflare Pages project `<projectPrefix><name>` that holds one production deployment. The DNS zone stays at deSEC on purpose: the deSEC token can touch only `dshai.reggilion.com`, so a leaked token never reaches the records of the parent domain, and the Cloudflare token needs no zone access. A deSEC `CNAME` record points `<name>` at the project's `*.pages.dev` host, and Cloudflare validates the name through that record and issues the certificate itself.

1. The Pages project is created the first time.
2. The custom domain `<name>.<zone>` is attached to the project. Cloudflare answers for a custom domain only after the project claims it; a CNAME alone ends in a 522.
3. The deSEC `CNAME` is written, and the publish waits until deSEC's own nameservers answer it.
4. The files are uploaded by Direct Upload: the assets Cloudflare lacks are sent under their BLAKE3 hashes, then one production deployment lists every path's hash. `_headers`, `_redirects`, and `_routes.json` travel beside the manifest as Pages configuration.
5. The publish waits for the deployment (default 90 seconds). If the custom domain is not active, Cloudflare is asked to validate it again.

A new name serves over HTTP within a minute or two, and HTTPS follows once Cloudflare has validated the CNAME and issued the certificate, usually minutes. An existing site updates within seconds. The project also answers at `https://<project>.pages.dev` as soon as it is deployed. `remove` deletes the DNS record first, then detaches the domain, then deletes the project, so the name never points at a project that no longer claims it. Publishing the name again creates the project afresh.

<a id="the-site-tool"></a>
## The `site` tool

| Action | Arguments | Result |
|---|---|---|
| `publish` | `name`; `files` (`[{path, content, base64?}]`) or `dir` (absolute folder); `title`; `wait_seconds` | The URL (https once it serves, http before), the deployment state, the project address, and notes on DNS and HTTPS timing. |
| `list` | — | Every site with its URL and title; sites without a DNS name are marked. |
| `status` | `name` | Project, DNS record, custom domain state, latest deployment, and what http and https answer. It also asks Cloudflare to validate a pending domain again. |
| `secure` | `name` (optional) | Asks Cloudflare to validate pending domains again, for one site or every site, and reports what each host serves. |
| `remove` | `name` | The steps taken. |

A site needs `index.html` at its root. Paths must be relative and stay inside the site, and `.git` is refused. `_worker.js` is refused, since sites are static. A publish allows at most 1000 files, 25 MB per file, and 75 MB in total. Names are DNS labels of 1-40 lowercase letters, digits, and inner hyphens; `www`, `mail`, `api`, `ns`, `ns1`, and `ns2` are reserved. The site's title is stored as the deployment's commit message, so republishing without a title keeps it.
<a id="kernel-helpers"></a>
## Kernel helpers

`python/kiln/runtime/sites_tools.py` binds to the kernel's `call_tool`, so the helpers drive this tool and hold no credentials of their own.

| Helper | Use |
|---|---|
| `site_publish(name, source, title=None, wait_seconds=90)` | `source` is a folder, a dict `{path: str \| bytes \| Path}`, or one HTML string. |
| `site_starter(kind, title, folder=None)` | Writes a starter to edit: `page`, `slides` (reveal.js), `illustration` (canvas animation), or `chart` (Chart.js). |
| `site_status(name)`, `site_list()`, `site_remove(name)` | The tool's other actions. |
| `site_wait_https(name, timeout=1800, every=60)` | Polls until the site answers over https. |

## Model Experience

### `site`

#### What the model sees

The tool's description lists the uses (illustrations, slide decks, explainers, charts, diagrams, reports, prototypes, games), the five actions, that each site is a public page and must never carry secrets, and the timing for a new name. The parameters are `action`, `name`, `files`, `dir`, `title`, and `wait_seconds`.

#### Token effect

The schema adds about 450 tokens to every request while the row is enabled. A result is a few lines of text.

#### KV Cache effect

The schema is fixed text, so it stays inside the cached tool prefix; enabling or disabling the row changes that prefix once.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Static hosting only: no server code (`_worker.js` is refused), and every site is a public page.
- A new name waits on Cloudflare to validate the CNAME and issue the certificate; the project's own `*.pages.dev` address works meanwhile.
- One Pages project per site, so the account's project limit (100 on the free plan) caps the number of sites.
- The Cloudflare token needs the Pages permission, which is separate from the tunnel and DNS token: a token without it is refused with a 403 on the first publish.