# KaleidoScope

KaleidoScope is a private single-user workspace for multi-file scientific LaTeX projects. The application stores project manifests, immutable checkpoints, assistant conversations and preferences in D1. R2 holds content-addressed file bytes and build artifacts. Browsers keep interrupted editing drafts locally until the cloud save succeeds.

## Use the workspace

Open the private Site as its owner. Create a research article, choose a publication template, or use **Import → Project ZIP**. For an account export organized as one folder per manuscript, use **Import → Prism project export**. Existing ZIP paths, source bytes, directories and binary figures survive project export. Prism conversations stored as JSON remain source attachments. An actual Prism export has to be checked independently because Prism’s archives can differ by export type.

Use **Project → Main document and engine** when the inferred root document needs adjusting. Build with **Compile** or the shortcut in **Settings**. The first compilation in a browser downloads the compiler and TeX Live packages. A failed build keeps the last successful PDF available. Projects containing tools that require native shell execution will need a compatible external TeX environment.

Enter an OpenAI API key through **Settings → OpenAI credentials** and choose **Test saved connection**. The browser sends the key once to the authenticated workspace. The server stores AES-GCM ciphertext under a deployment-managed key. Generate a separate key if you need separate OpenAI usage and billing. Use **Proposals** to review staged file changes and compile a selected set before approval. A project revision change invalidates pending edits. Version History can restore the pre-approval checkpoint.

## Backup and migration

Use **Workspace → Download backup** for project state, files, snapshots, staged changes, generated PDFs, SyncTeX, saved assistant conversations and settings. API credentials and usage accounting are excluded. Test restore before retiring the old deployment and keep the downloaded ZIP in your own private storage. A restore imports independent project copies and applies the saved preferences. It preserves current projects and uses new project IDs. Each project is restored transactionally. A failure during a workspace-wide restore may leave earlier projects already restored.

For a new Sites deployment, reuse the source in this directory and register a new private Site. Replace only the Site identity in the hosting manifest and preserve the D1 and R2 bindings. Create a new random `KEY_ENCRYPTION` secret of at least 40 characters, then deploy the bundle and restore the data in the browser. Enter the OpenAI API key again. A compatible runtime needs the Worker fetch API, D1-compatible statements, an R2-compatible object binding and trusted owner authentication. The Worker presently trusts the identity injected by Sites. Before deploying to a different provider, adapt the ingress to verify the owner's authentication server-side and prevent forwarding user-supplied identity headers.

The project source ZIP is the portable submission input for external TeX installations. For reproducible submissions, check the target venue’s own TeX engine and package version. Retain the successful PDF alongside the source.

## Development

Use Node.js 22.19 or newer. Run `npm ci`, `npm run build`, then `npm test`. Run `npm run dev` for the local Workerd and Miniflare preview on loopback. It uses a fixed local test identity and durable files under `.local`. Production uses Sites authentication and hosted bindings. `node tests/browser.mjs` exercises the browser flows. Set `KALEIDOSCOPE_CHROME` to a Chrome path or `KALEIDOSCOPE_TEST_URL` to a deployment origin. An authenticated test context can supply `KALEIDOSCOPE_BROWSER_STATE` from an authorized browser session. Keep authentication state outside the repository.

The browser compiler uses a pinned BusyTeX 1.4.1 API and the upstream TeX Live 2026 distribution. The Worker verifies the executable script and WASM digests. It streams public TeX package data under the private origin. The compiler runs in an isolated Web Worker with shell escape disabled. Its network policy restricts access to compiler assets. Large compilations depend on the browser’s memory and cache. Limits are 24 MiB per file, 120 MiB per project and 1,500 files. The app preserves file bytes in object storage and shares identical content between versions.

## Licensing

KaleidoScope is distributed under AGPL-3.0-or-later. See [LICENSE](LICENSE) and [THIRD_PARTY.md](THIRD_PARTY.md). [Architecture evaluation](FOUNDATION.md) records the source inspection and platform tradeoffs.
