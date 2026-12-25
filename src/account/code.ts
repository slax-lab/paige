/** Finds the code in a typed or pasted text, for example "123 456" or a line of the mail. */
export function findCode(text: string): string {
  const plain = text.normalize("NFKC");
  const code = plain.match(/(?<!\d)\d{3}[\s-]?\d{3}(?!\d)/)?.[0] ?? plain;
  return code.replace(/\D/g, "").slice(0, 6);
}
