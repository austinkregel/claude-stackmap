/**
 * The contract with `ghidra_scripts/StackmapExport.java`. FORMAT_VERSION must equal the constant of
 * the same name in that file; plugin-test compares them, so a change to either without the other
 * fails the suite rather than producing an export stackmap misreads.
 */
export const FORMAT_VERSION = 4;

/** Sections of an export that hold one row each, in the order the script writes them. */
export const ROW_SECTIONS = ["memory_blocks", "strings", "pointer_hits", "types", "data", "comments", "instructions", "functions"] as const;

/** Everything else at the top level: single values or small objects. */
export const VALUE_KEYS = [
  "format_version",
  "exporter",
  "project",
  "program_database",
  "program",
  "undefined_string_min_length",
  "pointer_scan",
  "counts",
  "export_seconds",
] as const;

/** Every key of the `counts` object, each a whole number. */
export const COUNT_KEYS = [
  "data_labels",
  "labels_on_instructions",
  "labels_not_in_memory",
  "defined_data_without_label",
  "comments",
  "comment_addresses_not_exported",
  "functions",
  "function_bytes",
  "decompiled",
  "decompile_failed",
  "decompile_timeout",
] as const;

/** The comment kinds Ghidra has, as the export names them. */
export const COMMENT_KINDS = ["plate", "pre", "eol", "post", "repeatable"] as const;

export type RowSection = (typeof ROW_SECTIONS)[number];
export type CommentKind = (typeof COMMENT_KINDS)[number];
