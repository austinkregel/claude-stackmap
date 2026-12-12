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

/**
 * The reference types Ghidra counts as calls (`RefType.isCall()`) and as jumps (`isJump()`), by the name
 * an export gives them. Listed rather than matched on "CALL": CALLOTHER_OVERRIDE_JUMP is a jump.
 */
export const CALL_REF_TYPES = [
  "UNCONDITIONAL_CALL",
  "CONDITIONAL_CALL",
  "COMPUTED_CALL",
  "CONDITIONAL_COMPUTED_CALL",
  "CALL_TERMINATOR",
  "COMPUTED_CALL_TERMINATOR",
  "CONDITIONAL_CALL_TERMINATOR",
  "CALL_OVERRIDE_UNCONDITIONAL",
  "CALLOTHER_OVERRIDE_CALL",
] as const;
export const JUMP_REF_TYPES = [
  "UNCONDITIONAL_JUMP",
  "CONDITIONAL_JUMP",
  "COMPUTED_JUMP",
  "CONDITIONAL_COMPUTED_JUMP",
  "JUMP_TERMINATOR",
  "JUMP_OVERRIDE_UNCONDITIONAL",
  "CALLOTHER_OVERRIDE_JUMP",
] as const;

/** Names from the lists above as the inside of a SQL `IN (…)`. */
export const sqlNames = (names: readonly string[]) => names.map((n) => `'${n}'`).join(", ");

/** The address space Ghidra keeps imported functions in; they are in no section of their own. */
export const EXTERNAL_SPACE = "EXTERNAL";

export type RowSection = (typeof ROW_SECTIONS)[number];
export type CommentKind = (typeof COMMENT_KINDS)[number];
