export const DEFAULT_INLINE_OUTPUT_CHARACTERS = 12_000;

export interface OutputPreview {
  text: string;
  originalCharacters: number;
  originalLines: number;
  inlineCharacters: number;
  omittedCharacters: number;
  truncated: boolean;
}

const TRUNCATION_MARKER =
  "\n... DevSpace inline preview truncated; narrow the command or read a smaller range to retrieve more ...\n";

function characters(value: string): string[] {
  return Array.from(value);
}

function lineCount(value: string): number {
  if (value.length === 0) return 0;
  return value.endsWith("\n")
    ? value.slice(0, -1).split("\n").length
    : value.split("\n").length;
}

export function createOutputPreview(
  value: string,
  maxCharacters = DEFAULT_INLINE_OUTPUT_CHARACTERS,
): OutputPreview {
  if (!Number.isInteger(maxCharacters) || maxCharacters < 1) {
    throw new Error("Inline output limit must be a positive integer.");
  }

  const source = characters(value);
  if (source.length <= maxCharacters) {
    return {
      text: value,
      originalCharacters: source.length,
      originalLines: lineCount(value),
      inlineCharacters: source.length,
      omittedCharacters: 0,
      truncated: false,
    };
  }

  const marker = characters(TRUNCATION_MARKER);
  if (maxCharacters <= marker.length) {
    const text = source.slice(0, maxCharacters).join("");
    return {
      text,
      originalCharacters: source.length,
      originalLines: lineCount(value),
      inlineCharacters: maxCharacters,
      omittedCharacters: source.length - maxCharacters,
      truncated: true,
    };
  }

  const available = maxCharacters - marker.length;
  const headLength = Math.ceil(available * 0.65);
  const tailLength = available - headLength;
  const text = [
    ...source.slice(0, headLength),
    ...marker,
    ...source.slice(source.length - tailLength),
  ].join("");
  return {
    text,
    originalCharacters: source.length,
    originalLines: lineCount(value),
    inlineCharacters: maxCharacters,
    omittedCharacters: source.length - headLength - tailLength,
    truncated: true,
  };
}

export function outputReceiptText(preview: OutputPreview, status?: string): string {
  const prefix = status ? `${status} ` : "";
  if (!preview.truncated) {
    return `${prefix}Complete output is included in content (${preview.originalCharacters} characters, ${preview.originalLines} lines).`;
  }
  return `${prefix}Content contains a bounded head/tail preview (${preview.inlineCharacters} of ${preview.originalCharacters} characters, ${preview.originalLines} original lines; ${preview.omittedCharacters} characters omitted).`;
}

export function outputMetadata(preview: OutputPreview) {
  return {
    outputCharacters: preview.originalCharacters,
    outputLines: preview.originalLines,
    inlineOutputCharacters: preview.inlineCharacters,
    inlineOutputTruncated: preview.truncated,
    omittedOutputCharacters: preview.omittedCharacters,
  };
}
