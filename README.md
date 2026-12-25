# doctopdf

**Turn DOCX, Markdown, and self-contained HTML documents into a single PDF with one HTTP request.**

*A Bun + Hono service using Effect, LibreOffice for DOCX, Chromium or Fagus for Markdown and HTML, and pdf-lib for merging pages.*

![Both upload routes send DOCX to LibreOffice and Markdown or HTML to the selected engine. The service merges the PDFs in manifest order.](docs/architecture/doctopdf-architecture.svg)

Markdown passes through a theme before it reaches `HtmlRenderer`. Standalone HTML goes there directly. [`HTML_RENDERER`](#choosing-an-html-renderer) selects Chromium (the default) or Fagus for both paths.

[Interactive diagram](docs/architecture/doctopdf-architecture.html) · [Editable Archify source](docs/architecture/doctopdf-architecture.json)

You can mix three input types in a single request.

- DOCX templates rendered with `docxtemplater`
- Markdown files expanded into themed HTML and printed with the [selected renderer](#choosing-an-html-renderer)
- [Self-contained HTML](#self-contained-html) files printed with their own layout and styles

The service accepts either individual multipart file uploads or a single zip archive, converts each document to PDF, merges the PDFs in manifest order, and streams the final file back in the response.

## How it works

1. The client sends a multipart request containing a JSON manifest plus document files.
2. LibreOffice converts each DOCX file after template expansion.
3. The selected renderer prints Markdown after variable expansion and theme application.
4. The same renderer prints standalone HTML using the document's own print CSS.
5. `pdf-lib` merges all pages in manifest order.
6. The merged PDF is returned as `application/pdf`.

## Endpoints

### `GET /healthz`

Simple health check:

```json
{ "status": "ok" }
```

### `POST /render`

Accepts `multipart/form-data` with:

| Part | Type | Required | Description |
| --- | --- | --- | --- |
| `manifest` | JSON string or JSON file | yes | Rendering instructions. |
| document parts | file uploads | yes | One file per manifest entry. The multipart field name must match `documents[].field`. |

Manifest shape:

```json
{
  "variables": {
    "title": "Monthly report",
    "subtitle": "March 2026",
    "customerName": "Acme"
  },
  "theme": "default",
  "outputName": "report.pdf",
  "documents": [
    {
      "field": "cover",
      "type": "docx",
      "filename": "cover.docx"
    },
    {
      "field": "invoice",
      "type": "html"
    },
    {
      "field": "summary",
      "type": "markdown",
      "filename": "summary.pdf"
    }
  ]
}
```

Notes:

- `documents` must contain at least one entry.
- `type` can be `docx` (the default), `markdown`, `md`, or `html`.
- `filename` is optional. If omitted, the uploaded filename is used.
- `outputName` defaults to `document.pdf`.
- Files are merged in the order listed in `documents`.
- `documents[].delimiters` can override the placeholder syntax for one DOCX or Markdown document. See [Custom delimiters](#custom-delimiters).

Example:

```bash
curl -X POST http://localhost:3000/render \
  -F 'manifest={
    "variables":{"title":"Quarterly Review","subtitle":"Q1 2026","customerName":"Acme"},
    "theme":"default",
    "outputName":"quarterly-review.pdf",
    "documents":[
      {"field":"cover","type":"docx"},
      {"field":"invoice","type":"html"},
      {"field":"summary","type":"markdown"}
    ]
  }' \
  -F 'cover=@./cover.docx' \
  -F 'invoice=@./invoice.html' \
  -F 'summary=@./summary.md' \
  -o quarterly-review.pdf
```

### `POST /render-zip`

Accepts `multipart/form-data` with:

| Part | Type | Required | Description |
| --- | --- | --- | --- |
| `manifest` | JSON string or JSON file | yes | Rendering instructions. |
| `archive` | zip file | yes | Zip archive containing the source documents. |

Manifest shape:

```json
{
  "variables": {
    "title": "Monthly report",
    "subtitle": "March 2026"
  },
  "theme": "color",
  "outputName": "report.pdf",
  "documents": [
    {
      "file": "cover.docx",
      "type": "docx"
    },
    {
      "file": "reports/invoice.html",
      "type": "html"
    },
    {
      "file": "sections/summary.md",
      "type": "markdown",
      "filename": "summary.pdf"
    }
  ]
}
```

Notes:

- `documents[].file` must match a path inside the zip archive.
- Zip paths are normalized and rejected if they are absolute or contain `..`.
- Files are extracted and rendered only if they are listed in the manifest.
- DOCX and Markdown entries accept the same [custom delimiters](#custom-delimiters) as individual uploads.

Example:

```bash
curl -X POST http://localhost:3000/render-zip \
  -F 'manifest={
    "variables":{"title":"Quarterly Review","subtitle":"Q1 2026"},
    "theme":"color",
    "outputName":"quarterly-review.pdf",
    "documents":[
      {"file":"cover.docx","type":"docx"},
      {"file":"reports/invoice.html","type":"html"},
      {"file":"sections/summary.md","type":"markdown"}
    ]
  }' \
  -F 'archive=@./bundle.zip' \
  -o quarterly-review.pdf
```

## Self-contained HTML

Use `"type": "html"` for a complete UTF-8 document. You can submit it on its own or alongside other documents. The selected renderer prints it directly, so the file controls its own layout. Text such as `{{customerName}}`, `__STYLES__`, and Markdown syntax prints literally even when the manifest supplies variables, delimiters, or a theme.

Include CSS in the document and embed images and custom fonts with `data:` URLs. HTML uploads render with JavaScript disabled. Both engines block network requests and access to local files, including sibling assets in a ZIP. The PDF can omit assets that rely on those paths.

Both engines print backgrounds, apply `@media print` rules and page breaks, and use A4 unless the stylesheet sets an `@page` size.

Open the [sample invoice](tests/fixtures/html/invoice.html) in a browser to see an itemised invoice and a work log with an illustrated header and an hours chart. The example embeds its artwork and prints on two A5 pages. With the service running, try it from the repository root.

```bash
curl --fail-with-body http://localhost:3000/render \
  -F 'manifest={"documents":[{"field":"invoice","type":"html"}]}' \
  -F 'invoice=@tests/fixtures/html/invoice.html;type=text/html' \
  -o invoice.pdf
```

## Templating rules

### DOCX templates

DOCX files are rendered with `docxtemplater`. By default, use placeholders such as:

```text
{title}
{customerName}
```

Values come from `manifest.variables`.

### Markdown documents

By default, Markdown files use `{{variable}}` interpolation before Markdown is rendered:

```md
# {{title}}

Prepared for {{customerName}}
```

Missing Markdown variables resolve to an empty string.

Theme names must be a single directory name containing letters, digits, underscores, or hyphens, beginning with a letter or digit. Custom directories under `themes/` remain supported; paths and traversal sequences are rejected.

### Custom delimiters

DOCX and Markdown placeholder delimiters are configurable independently. The effective pair for each document is selected in this order, with later settings taking priority:

1. Built-in defaults: `{` / `}` for DOCX, `{{` / `}}` for Markdown.
2. Environment settings for that format, including variables loaded from `.env`.
3. The document's optional `delimiters` object in the manifest.

The `md` alias uses the same settings as `markdown`. An override applies to that document only; one request can combine different placeholder conventions.

For example, set these environment variables to use `[title]` in DOCX and `[[title]]` in Markdown:

```dotenv
DOCX_DELIMITER_START="["
DOCX_DELIMITER_END="]"
MARKDOWN_DELIMITER_START="[["
MARKDOWN_DELIMITER_END="]]"
```

Bun loads `.env` files automatically when running locally. For container deployments, supply these values through the container's environment. Environment defaults are read when the application starts, so restart the service after changing them.

Both environment variables for a format must be set together to nonempty strings. An incomplete or empty environment pair prevents startup and reports the variable names. Leave both variables unset to keep that format's built-in defaults.

To choose delimiters for individual uploads, add `delimiters` to a document entry:

```json
{
  "variables": { "title": "Quarterly Review" },
  "documents": [
    {
      "field": "cover",
      "type": "docx",
      "delimiters": { "start": "{", "end": "}" }
    },
    {
      "field": "summary",
      "type": "markdown",
      "delimiters": { "start": "<%", "end": "%>" }
    }
  ]
}
```

Here the DOCX template uses `{title}` and the Markdown file uses `<%title%>`, regardless of environment defaults. Omitting `delimiters` inherits the configured defaults for the document's format.

ZIP manifests accept the same option on entries identified by `file`, for example:

```json
{
  "file": "sections/summary.md",
  "type": "md",
  "delimiters": { "start": "<%", "end": "%>" }
}
```

A document override must supply both `start` and `end` as nonempty strings; invalid overrides return `400`. Delimiters are matched literally, including regex punctuation. Markdown expansion still occurs before parsing, including inside code spans and fenced code blocks.

HTML theme markers keep their existing syntax: `{{content}}`, `{{title}}`, other `{{...}}` placeholders, and `__STYLES__` are independent of document delimiter settings.

## Themes

Markdown documents are rendered through a theme stored under [`themes/`](themes).

Available themes in this repository:

- `default`
- `color`

Each theme contains:

- `template.html`: HTML wrapper
- `theme.css`: CSS injected into the template

Theme template conventions:

- `{{content}}` is replaced with rendered Markdown HTML
- `__STYLES__` is replaced with the theme CSS
- other `{{...}}` placeholders are resolved from `manifest.variables`

If a referenced theme directory does not exist, rendering fails.

## Choosing an HTML renderer

Set `HTML_RENDERER` in the environment or `.env` and restart the service. The choice applies to Markdown (including `md`) and standalone HTML on both upload endpoints. DOCX still uses LibreOffice. Existing manifests work unchanged.

- `chromium` (default) uses Playwright. Keep this setting for Markdown that depends on JavaScript or remote images.
- `fagus` uses the [Fagus](https://github.com/nforst/fagus) worker. It runs no scripts and fetches no remote assets, including in Markdown. Embed images and fonts with `data:` URLs. Check custom themes for differences in font metrics, CSS support and pagination.

Only the selected engine starts, on the first Markdown or HTML job. An empty or unknown setting prevents startup. If the selected engine fails, the request fails without switching engines.

After installing dependencies, you can start a local instance with Fagus.

```bash
HTML_RENDERER=fagus bun start
```

## Local development

### Prerequisites

To run outside Docker, the host machine needs:

- Bun 1.5.0 (pinned in [mise.toml](mise.toml), [package.json](package.json), and the [Dockerfile](Dockerfile))
- LibreOffice with `soffice` available on `PATH`
- For the default renderer, a Chromium executable available to Playwright or specified by `CHROMIUM_PATH`
- For Fagus, install the platform-specific worker with `bun install` and keep optional dependencies enabled

The service uses:

- LibreOffice for DOCX -> PDF conversion
- Playwright Core with Chromium or the Fagus worker for Markdown and HTML -> PDF rendering
- `pdf-lib` for PDF merging

### Start the service

If you use mise, run `mise install` in the repository root. The project pin leaves your global default unchanged. If your shell hasn't activated mise, prefix the commands below with `mise exec --`. For example, `mise exec -- bun --version` should print `1.5.0`.

```bash
bun install --frozen-lockfile
bun dev
```

The server listens on `http://localhost:3000` by default.

For a production-style local run:

```bash
bun start
```

## Testing

Run Bun's formatting and lint checks, then type-check with `tsc --noEmit`.

```bash
bun run check
bun run typecheck
```

Use `bun run format` to apply formatting and sort imports. [bunfig.toml](bunfig.toml) excludes HTML fixtures, theme templates, architecture exports, Markdown, and YAML from formatting. Bun formats theme CSS but only lints JavaScript and TypeScript in this project.

The repository includes three test layers:

- unit tests for schema validation, filename handling, zip path safety, and DOCX templating
- integration tests for the HTTP layer using injected fakes for LibreOffice and both HTML renderers
- Docker-backed end-to-end tests for the real rendering pipeline

Run the fast suite:

```bash
bun run test:fast
```

Run the Docker e2e suite:

```bash
bun run test:e2e
```

Run everything:

```bash
bun run test:all
```

Note:

- `bun test` is Bun's built-in test discovery command and will run all matching tests in the repository, including [`tests/e2e/`](tests/e2e)
- use `bun run test:fast` when you want only unit + integration tests

Test fixtures live under [`tests/fixtures/`](tests/fixtures). The `.docx` fixtures are generated from source XML in [`tests/fixtures/docx-src/`](tests/fixtures/docx-src), so they can be reviewed and regenerated deterministically:

```bash
bun run fixtures:generate
```

## Docker

Release images are published to [`fredericlatour/doctopdf`](https://hub.docker.com/r/fredericlatour/doctopdf) for `linux/amd64`. Once the first image release is published:

```bash
docker run -d --name doctopdf --restart unless-stopped \
  -p 127.0.0.1:3000:3000 fredericlatour/doctopdf:latest
```

Pin a specific release tag for predictable upgrades. Only stable releases update `latest`. Release publishing setup is documented in [RELEASING.md](RELEASING.md).

The [Dockerfile](Dockerfile) includes LibreOffice, Chromium, Fagus, Poppler utilities, baseline fonts, and the built-in themes.

Build the image locally and run the service with Fagus.

```bash
docker build -t doctopdf .
docker run --rm -p 3000:3000 -e HTML_RENDERER=fagus doctopdf
```

Omit `-e HTML_RENDERER=fagus` to use the default Chromium engine. The image sets `CHROMIUM_PATH=/usr/bin/chromium`.

## Fonts

The Docker image includes:

- DejaVu
- Liberation
- Carlito

Custom fonts can be added by placing `.ttf` or `.otf` files in [`fonts/`](fonts) before building the image. They are copied into `/usr/local/share/fonts/custom` and cached during the image build.

## Configuration

Optional environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port. |
| `HTML_RENDERER` | `chromium` | Choose `chromium` or `fagus` for [Markdown and HTML](#choosing-an-html-renderer). |
| `CHROMIUM_PATH` | unset locally, `/usr/bin/chromium` in Docker | Chromium only. Override the executable path. |
| `DOCX_DELIMITER_START` | unset (uses `{`) | Opening DOCX delimiter; set together with `DOCX_DELIMITER_END`. |
| `DOCX_DELIMITER_END` | unset (uses `}`) | Closing DOCX delimiter; set together with `DOCX_DELIMITER_START`. |
| `MARKDOWN_DELIMITER_START` | unset (uses `{{`) | Opening Markdown delimiter; set together with `MARKDOWN_DELIMITER_END`. |
| `MARKDOWN_DELIMITER_END` | unset (uses `}}`) | Closing Markdown delimiter; set together with `MARKDOWN_DELIMITER_START`. |
| `FORMDATA_TIMEOUT_MS` | `30000` | Budget for reading and parsing the multipart body; `0` disables it. |
| `MARKDOWN_TIMEOUT_MS` | `30000` | Per-document budget for Markdown and HTML with either engine. `0` disables it. The budget includes Fagus worker startup. Chromium launch and connection each have a separate budget of the same duration, or 30 seconds when disabled. |
| `MARKDOWN_WAIT_UNTIL` | `domcontentloaded` | Chromium only. Markdown accepts `load`, `domcontentloaded`, or `networkidle`. Standalone HTML waits for `load`. |
| `MARKDOWN_IDLE_MS` | `0` | Close the selected renderer after this period of inactivity. `0` keeps it until shutdown. |
| `MARKDOWN_CLOSE_TIMEOUT_MS` | `5000` | Chromium only. Timeout for closing pages and the browser cleanly. Fagus manages worker shutdown internally. |
| `MARKDOWN_DEBUG` | unset | Set to `1` to log Markdown rendering phases. |
| `MARKDOWN_MAX_CHARS` | unset | Reject Markdown input longer than this value. |
| `DOCX_TIMEOUT_MS` | `60000` | Positive timeout for each LibreOffice conversion after acquiring its concurrency permit. |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Positive drain period before shutdown interrupts remaining requests. |

The `RenderConfig` service loads and validates configuration once at startup using Effect Config. Numeric settings must be nonnegative integers (port: 0–65535); close, DOCX, and shutdown timeouts must be positive. Invalid numbers, wait conditions, or incomplete delimiter pairs stop startup with a typed configuration error. Bun continues to load `.env` files.

Documents render sequentially in manifest order. Across requests, HTML and Markdown share one rendering permit. LibreOffice conversions have a separate permit. The converter service owns an isolated LibreOffice profile, reused under its single permit and removed on shutdown. This prevents conversion being forwarded to an unrelated process while avoiding profile initialization on every request.

Client disconnects interrupt their request effects. Scoped cleanup closes pages, stops conversion process groups, and removes job directories. SIGINT/SIGTERM stop intake, allow the configured drain period, then interrupt outstanding jobs and dispose shared services. The selected renderer can restart after failure or cancellation.

Timeouts are operation budgets, not hard wall-clock response guarantees: queued work waits for a permit, cleanup takes additional time, and local filesystem operations are awaited before deleting their paths. PDF merging is awaited to completion before workspace cleanup and has no timeout; `MERGE_TIMEOUT_MS` has been removed and is ignored if present. Synchronous template/Markdown work also cannot be preempted while JavaScript is executing; strict CPU deadlines would require worker isolation. Requests, ZIP inputs, and selected ZIP entries are still buffered in memory.

## Error behavior

Common request failures include:

- missing `manifest`
- missing required file parts
- invalid JSON manifest
- empty `documents` array
- incomplete, empty, or non-string document delimiters
- DOCX template rendering errors
- LibreOffice conversion failures
- missing files inside zip archives
- invalid zip paths
- Markdown or HTML rendering failures

Client input, invalid archives, missing files, and DOCX template errors return `400` with a text message. Infrastructure failures (including Chromium, Fagus, or LibreOffice failures and missing theme assets), unexpected defects, and cleanup failures return `500` with a generic JSON message. Typed operation timeouts return `504` with a JSON message naming the stage. Interruption uses an empty `499` response if the connection is still writable; disconnected clients usually receive no response.

Original error causes remain available inside the Effect failure, but logs only contain safe error categories/stages and request/document identifiers, never uploaded content or variable values.

## Application architecture

The source folders separate application setup, HTTP handling, Effect services, and document helpers:

```text
src/
├── main.ts                      # Entrypoint and shutdown signals
├── shared/
│   └── errors.ts                # Shared input, conversion and timeout errors
├── app/
│   └── runtime.ts               # Effect layer composition
├── http/
│   ├── app.ts                   # Hono routes and HTTP error mapping
│   ├── errors.ts                # Server failures and safe logging
│   └── server.ts                # Server startup and drain/disposal
├── services/
│   ├── config.ts                # Effect configuration service and defaults
│   ├── document-renderer.ts     # Shared rendering pipeline
│   ├── docx-renderer.ts         # DOCX conversion with LibreOffice
│   ├── markdown-renderer.ts     # Markdown rendering
│   ├── html-renderer.ts         # Engine selection and shared session lifetime
│   ├── chromium.ts              # Playwright and standalone HTML isolation
│   ├── fagus.ts                 # Fagus worker adapter
│   ├── pdf-merger.ts
│   ├── job-workspace.ts
│   ├── zip-reader.ts
│   └── cancellation.ts          # Cancellation support for async adapters
└── documents/
    ├── schemas.ts              # Zod request schemas and inferred types
    ├── docx-template.ts
    ├── theme.ts
    └── filenames.ts
```

### Service layer

- **HTTP adapter** — [`src/http/app.ts`](src/http/app.ts) owns HTTP parsing, Zod validation, and response/error mapping. Hono receives a typed request runner rather than touching services directly.
- **Rendering pipeline** — [`DocumentRenderer`](src/services/document-renderer.ts) loads each document from an uploaded file or ZIP entry, renders it in manifest order, then merges the resulting PDFs.
- **Errors** — Services define their own tagged failures. `DocumentRenderer` combines them in the `RenderError` type for the HTTP adapter. [Shared errors](src/shared/errors.ts) cover invalid input, conversion failures and timeouts.
- **Typed services** — `DocxRenderer`, `MarkdownRenderer`, `HtmlRenderer`, `ZipReader`, `PdfMerger`, and `JobWorkspace` expose typed Effect methods and are assembled with explicit layers in [`src/app/runtime.ts`](src/app/runtime.ts).

### Runtime and lifecycle

- **Startup and signals** — [`src/main.ts`](src/main.ts) starts the application; `BunRuntime.runMain` handles process signals.
- **Server ownership** — [`src/http/server.ts`](src/http/server.ts) acquires the Bun server after service initialization and owns the drain/disposal lifecycle: the server finalizer drains connections, then force-closes sockets, and request fibers are interrupted and awaited before dependency layers are released.
- **Scoped lifetime** — Effect scopes own the HTTP server, tracked request fibers, and shared services, including `RenderConfig`.
- **Shutdown watchdog** — a watchdog bounds process shutdown if a native adapter fails to settle.
- **Configuration** — the `RenderConfig` live layer defines environment validation and defaults, with an environment `ConfigProvider` that preserves empty values for validation.
- **Delimiters** — resolved once per document from its override or the configured format defaults, then passed explicitly to template helpers.
- **Job workspaces** — belong to request scopes; foreign asynchronous adapters await cancellation cleanup before releasing their scope or concurrency permit.

### Test composition

- The Hono adapter accepts a typed request runner: production tracks fibers in a scoped `FiberSet`, while tests can use `ManagedRuntime`.
- Tests replace services with `Layer.succeed`, keeping fast HTTP tests independent of external renderers. See [`tests/app.ts`](tests/app.ts) for test-layer composition and [`tests/config.ts`](tests/config.ts) for loading the live configuration layer with an isolated provider.
- Run `bun run check`, `bun run typecheck`, and `bun run test:fast`; `bun run test:e2e` additionally exercises both HTML engines, renderer cancellation, HTTP disconnects, and shutdown in Docker.
