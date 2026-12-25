import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import { Context, Data, Effect, Layer } from 'effect'
import {
  ensureDocxExtension,
  ensurePdfExtension,
  sanitizeFilename,
} from '../documents/filenames'
import type { DocumentDescriptor } from '../documents/schemas'
import {
  type ConversionError,
  InvalidInput,
  type RenderTimeout,
} from '../shared/errors'
import { RenderConfig } from './config'
import { DocxRenderer, type TemplateError } from './docx-renderer'
import { HtmlRenderer } from './html-renderer'
import {
  type JobDirectories,
  JobWorkspace,
  type WorkspaceError,
} from './job-workspace'
import { MarkdownRenderer } from './markdown-renderer'
import { PdfMerger } from './pdf-merger'
import {
  type InvalidArchive,
  normalizeZipPath,
  type ZipExtractResult,
  ZipReader,
} from './zip-reader'

export class MissingDocument extends Data.TaggedError('MissingDocument')<{
  message: string
}> {}

export type RenderError =
  | InvalidInput
  | InvalidArchive
  | MissingDocument
  | TemplateError
  | ConversionError
  | WorkspaceError
  | RenderTimeout

type MultipartSource = { kind: 'multipart'; files: Map<string, File> }
type DocumentFiles = MultipartSource | ({ kind: 'zip' } & ZipExtractResult)

export interface InputDocument extends Omit<DocumentDescriptor, 'field'> {
  reference: string
}
export interface RenderInput {
  documents: InputDocument[]
  variables: Record<string, unknown>
  theme: string
  outputName?: string
  source: MultipartSource | { kind: 'zip'; archive: Buffer }
}
export interface RenderOutput {
  bytes: Uint8Array
  filename: string
}

interface LoadedDocument {
  spec: InputDocument
  bytes: Buffer
  filename: string
}

const loadDocument = Effect.fnUntraced(function* (
  source: DocumentFiles,
  spec: InputDocument,
  index: number,
) {
  const key =
    source.kind === 'zip' ? normalizeZipPath(spec.reference) : spec.reference
  const file = key ? source.files.get(key) : undefined
  if (!file)
    return yield* Effect.fail(
      new MissingDocument({
        message:
          source.kind === 'multipart'
            ? `Missing ${spec.type.toUpperCase()} file for field "${spec.reference}"`
            : `Missing file "${spec.reference}" in zip archive`,
      }),
    )

  const uploaded = file instanceof File
  const bytes = uploaded
    ? yield* Effect.tryPromise({
        try: async () => Buffer.from(await file.arrayBuffer()),
        catch: (cause) =>
          new InvalidInput({
            message: 'Unable to read uploaded document',
            cause,
          }),
      })
    : file
  const name = spec.filename ?? (uploaded ? file.name : spec.reference)
  const filename =
    spec.type === 'docx' ? ensureDocxExtension(name) : ensurePdfExtension(name)
  return {
    spec,
    bytes,
    filename: `${index + 1}-${sanitizeFilename(filename)}`,
  }
})

export class DocumentRenderer extends Context.Service<
  DocumentRenderer,
  {
    render: (input: RenderInput) => Effect.Effect<RenderOutput, RenderError>
  }
>()('doctopdf/DocumentRenderer') {
  static layer = Layer.effect(
    DocumentRenderer,
    Effect.gen(function* () {
      const config = yield* RenderConfig
      const workspace = yield* JobWorkspace
      const docx = yield* DocxRenderer
      const markdown = yield* MarkdownRenderer
      const htmlRenderer = yield* HtmlRenderer
      const pdf = yield* PdfMerger
      const zip = yield* ZipReader

      const renderDocument = Effect.fnUntraced(function* (
        input: RenderInput,
        job: JobDirectories,
        { spec, bytes, filename }: LoadedDocument,
      ) {
        if (spec.type === 'docx')
          return yield* docx.render({
            bytes,
            variables: input.variables,
            delimiters: spec.delimiters ?? config.delimiters.docx,
            path: join(job.docx, filename),
            outputDir: job.pdf,
          })

        const text = bytes.toString('utf8')
        const rendered =
          spec.type === 'html'
            ? yield* htmlRenderer.render({ format: 'html', html: text })
            : yield* markdown.render({
                text,
                variables: input.variables,
                theme: input.theme,
                delimiters: spec.delimiters ?? config.delimiters.markdown,
              })
        const path = join(job.pdf, filename)
        yield* workspace.write(path, rendered)
        return path
      })

      const render = Effect.fn('documents.render')(function* (
        input: RenderInput,
      ) {
        const job = yield* workspace.acquire
        const source: DocumentFiles =
          input.source.kind === 'multipart'
            ? input.source
            : {
                kind: 'zip',
                ...(yield* zip.read(
                  input.source.archive,
                  input.documents.map((doc) => doc.reference),
                )),
              }
        const paths: string[] = []
        for (const [index, spec] of input.documents.entries()) {
          const document = yield* loadDocument(source, spec, index)
          const attributes = { documentIndex: index, format: spec.type }
          yield* Effect.logInfo('Rendering document').pipe(
            Effect.annotateLogs(attributes),
          )
          const path = yield* renderDocument(input, job, document).pipe(
            Effect.tapError((error) =>
              Effect.logError('Document rendering failed').pipe(
                Effect.annotateLogs({
                  ...attributes,
                  category: error._tag,
                }),
              ),
            ),
            Effect.withSpan('document.render', { attributes }),
          )
          paths.push(path)
        }
        const bytes = yield* pdf.merge(paths)
        return {
          bytes,
          filename: sanitizeFilename(
            ensurePdfExtension(input.outputName ?? 'document.pdf'),
          ),
        }
      }, Effect.scoped)
      return { render }
    }),
  )
}
