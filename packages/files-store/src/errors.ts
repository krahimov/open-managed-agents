/** Typed errors so HTTP handlers can map to status codes without leaking internals. */

export class FileNotFoundError extends Error {
  readonly code = "file_not_found";
  constructor(message = "File not found") {
    super(message);
  }
}

/** A `before_id` / `after_id` that names no file of this tenant. */
export class FileCursorNotFoundError extends Error {
  readonly code = "file_cursor_not_found";
  constructor(id: string) {
    super(`No file matches the cursor id: ${id}`);
  }
}
