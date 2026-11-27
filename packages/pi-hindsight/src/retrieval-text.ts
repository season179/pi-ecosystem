type Range = { start: number; end: number };

function* codeSpans(line: string, start: number): Generator<Range> {
  const runs = [...line.matchAll(/`+/g)];
  const nextRun = new Map<number, number>();
  const closing = new Array<number | undefined>(runs.length);
  const opens = new Array<number>(runs.length);
  for (let i = runs.length - 1; i >= 0; i--) {
    const width = runs[i][0].length;
    const offset = runs[i].index;
    let escape = offset;
    while (escape > 0 && line[escape - 1] === '\\') escape--;
    const skipped = (offset - escape) % 2;
    opens[i] = start + offset + skipped;
    closing[i] = skipped < width ? nextRun.get(width - skipped) : undefined;
    nextRun.set(width, i);
  }
  for (let i = 0; i < runs.length; i++) {
    const close = closing[i];
    if (close === undefined) continue;
    yield { start: opens[i], end: start + runs[close].index + runs[close][0].length };
    i = close;
  }
}

function* markdownCode(text: string): Generator<Range> {
  let fence: { start: number; marker: string; quoteDepth: number; indent: number } | undefined;
  for (const { 0: line, index } of text.matchAll(/[^\n]+(?:\n|$)|\n/g)) {
    const quote = /^(?: {0,3}>[ \t]?)*/.exec(line)![0];
    const depth = quote.split('>').length - 1;
    const rest = line.slice(quote.length);
    if (
      fence &&
      (depth < fence.quoteDepth || (rest.trim() && !rest.startsWith(' '.repeat(fence.indent))))
    ) {
      fence = undefined;
    }
    const indent =
      fence?.indent ?? /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}/.exec(rest)?.[0].length ?? 0;
    const delimiter = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(rest.slice(indent));
    if (fence) {
      if (
        delimiter &&
        depth === fence.quoteDepth &&
        delimiter[1][0] === fence.marker[0] &&
        delimiter[1].length >= fence.marker.length &&
        !delimiter[2].trim()
      ) {
        yield { start: fence.start, end: index };
        fence = undefined;
      }
    } else if (delimiter && (delimiter[1][0] === '~' || !delimiter[2].includes('`'))) {
      fence = { start: index + line.length, marker: delimiter[1], quoteDepth: depth, indent };
    } else {
      yield* codeSpans(line, index);
    }
  }
}

function hostBlocks(text: string): Range[] {
  const stack: Array<{ start: number; name: string; previous: number | undefined }> = [];
  const depth = new Map<string, number>();
  const blocks: Range[] = [];
  const tags = /<(\/?)(hindsight_pages|hindsight_page_refresh|orca_context)(>|\s[^<>]*>)/gi;
  for (const { 0: tag, 1: slash, 2: name, 3: tail, index } of text.matchAll(tags)) {
    if (slash ? tail !== '>' : tail.endsWith('/>')) continue;
    const key = name.toLowerCase();
    const match = depth.get(key);
    if (!slash) {
      depth.set(key, stack.length);
      stack.push({ start: index, name: key, previous: match });
      continue;
    }
    if (match === undefined) continue;
    const { start } = stack[match];
    while (stack.length > match) {
      const frame = stack.pop()!;
      if (frame.previous === undefined) depth.delete(frame.name);
      else depth.set(frame.name, frame.previous);
    }
    while (blocks.length && blocks[blocks.length - 1].start > start) blocks.pop();
    blocks.push({ start, end: index + tag.length });
  }
  return blocks;
}

function rewriteBlocks(
  text: string,
  blocks: Range[],
  replacement: (range: Range) => string,
): string {
  const parts: string[] = [];
  let start = 0;
  for (const block of blocks) {
    parts.push(text.slice(start, block.start), replacement(block));
    start = block.end;
  }
  parts.push(text.slice(start));
  return parts.join('');
}

export function stripRetrievalWrappers(text: string): string {
  const blocks = hostBlocks(text);
  if (!blocks.length) return text;
  const masked = rewriteBlocks(text, blocks, ({ start, end }) =>
    text.slice(start, end).replace(/[^ \t\r\n>]/g, 'x'),
  );
  const markdown = markdownCode(masked);
  let code = markdown.next();
  const unquoted = blocks.filter(({ start, end }) => {
    while (!code.done && code.value.end <= start) code = markdown.next();
    return code.done || code.value.start > start || code.value.end < end;
  });
  return rewriteBlocks(text, unquoted, () => '');
}
