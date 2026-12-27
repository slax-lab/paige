/** The number of digits of a code. */
export const DIGITS = 8;

/** Finds the code in a typed or pasted text, for example "1234 5678" or a whole sentence. */
export function findCode(text: string): string {
  const plain = text.normalize("NFKC");
  const code = plain.match(/(?<!\d)\d{4}[\s-]?\d{4}(?!\d)/)?.[0] ?? plain;
  return code.replace(/\D/g, "").slice(0, DIGITS);
}

/** Two groups are easier to read and to type. */
export const showCode = (code: string) => `${code.slice(0, 4)} ${code.slice(4)}`.trim();
