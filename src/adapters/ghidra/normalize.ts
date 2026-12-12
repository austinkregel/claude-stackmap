import { createHash } from "node:crypto";

/**
 * A function's normalized hash: what its code does, without where it is. Relinking or moving a function
 * leaves the hash alone; changing an instruction, a register, a constant, or a branch inside the
 * function changes it.
 *
 * The hash is sha256 over the function's instructions in address order, one line each: the mnemonic and
 * operands as Ghidra prints them, with numbers that depend on placement masked.
 *   - An address is always masked.
 *   - A scalar is masked in an operand that has a memory or external reference, or that a relocation
 *     writes into. Where some of that operand's scalars are the referenced address itself, only those are
 *     masked, so the 4 in `[ECX*0x4 + 0x402000]` still counts.
 *   - Every other number, and every mnemonic, register and operand size, is hashed as written.
 * A masked number is written `<*>`, or `<n>` when it is the address of the function's own instruction n,
 * so a branch to somewhere else in the same function is a change.
 *
 * ghidra_scripts/StackmapExport.java reports each number that could be masked: every address, and the
 * scalars of operands with a memory or external reference or a relocation. What to mask is decided here.
 * Changing these rules changes every hash, so every stamp written before reads as changed.
 */
export type NumberKind = "address" | "scalar";

/** One number in an instruction's text: where it is written, and its value as the export writes addresses. */
export interface OperandNumber {
  operand: number;
  start: number;
  length: number;
  kind: NumberKind;
  value: string;
}

/** A reference from an instruction, and the operand Ghidra put it on (negative: none). */
export interface OperandReference {
  to: string;
  operand: number;
}

/** Brackets a masked number's value until the function's own addresses are known. */
const MARK = "\u0001";
const MARKED = /\u0001([^\u0001]*)\u0001/g;

/** The instruction's text with each number to mask replaced by its value between marks. */
export function maskNumbers(text: string, numbers: OperandNumber[], refs: OperandReference[], where: string): string {
  if (text.includes(MARK)) throw new Error(`${where}: the instruction text holds a control character`);
  let out = "";
  let at = 0;
  for (const n of numbers) {
    const written = text.slice(n.start, n.start + n.length);
    if (n.start < at || n.start + n.length > text.length || !/^-?0x/.test(written)) {
      throw new Error(`${where}: ${JSON.stringify(n)} does not mark a number in ${JSON.stringify(text)}`);
    }
    out += text.slice(at, n.start) + (isMasked(n, numbers, refs) ? `${MARK}${n.value}${MARK}` : written);
    at = n.start + n.length;
  }
  return out + text.slice(at);
}

function isMasked(n: OperandNumber, numbers: OperandNumber[], refs: OperandReference[]): boolean {
  if (n.kind === "address") return true;
  const isTarget = (m: OperandNumber) => refs.some((r) => r.operand === m.operand && r.to === m.value);
  const targets = numbers.filter((m) => m.kind === "scalar" && m.operand === n.operand && isTarget(m));
  return targets.length === 0 || isTarget(n);
}

/** The hash of one function's masked instructions, given in address order. */
export function hashInstructions(instructions: Array<{ address: string; masked: string }>): string {
  const ordinal = new Map(instructions.map((ins, i) => [ins.address, i]));
  const hash = createHash("sha256");
  for (const ins of instructions) {
    hash.update(`${ins.masked.replace(MARKED, (_, value: string) => `<${ordinal.get(value) ?? "*"}>`)}\n`);
  }
  return hash.digest("hex");
}
