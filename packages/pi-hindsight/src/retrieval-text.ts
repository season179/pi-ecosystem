type Range = { start: number; end: number };

function* codeSpans(text: string, start: number, end: number): Generator<Range> {
  const runs = [...text.slice(start, end).matchAll(/`+/g)];
  const nextRun = new Map<number, number>();
  const closing = new Array<number | undefined>(runs.length);
  const opens = new Array<number>(runs.length);
  for (let i = runs.length - 1; i >= 0; i--) {
    const width = runs[i][0].length;
    const offset = start + runs[i].index;
    let escape = offset;
    while (escape > start && text[escape - 1] === '\\') escape--;
    const skipped = (offset - escape) % 2;
    opens[i] = offset + skipped;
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
  let start = 0;
  let quoteDepth = 0;
  let fence: { start: number; marker: string; quoteDepth: number } | undefined;
  for (const { 0: line, index } of text.matchAll(/[^\n]+(?:\n|$)|\n/g)) {
    const quote = /^(?: {0,3}>[ \t]?)*/.exec(line)![0];
    const depth = quote.split('>').length - 1;
    if (fence && depth < fence.quoteDepth) {
      yield { start: fence.start, end: index };
      fence = undefined;
      start = index;
    }
    const rest = line.slice(quote.length);
    const delimiter = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(rest);
    const lineEnd = index + line.length;
    if (fence) {
      if (
        delimiter &&
        depth === fence.quoteDepth &&
        delimiter[1][0] === fence.marker[0] &&
        delimiter[1].length >= fence.marker.length &&
        !delimiter[2].trim()
      ) {
        yield { start: fence.start, end: lineEnd };
        fence = undefined;
        start = lineEnd;
      }
    } else if (delimiter && (delimiter[1][0] === '~' || !delimiter[2].includes('`'))) {
      yield* codeSpans(text, start, index);
      fence = { start: index, marker: delimiter[1], quoteDepth: depth };
    } else if (!rest.trim() || depth !== quoteDepth) {
      yield* codeSpans(text, start, index);
      start = rest.trim() ? index : lineEnd;
    }
    quoteDepth = depth;
  }
  if (fence) yield { start: fence.start, end: text.length };
  else yield* codeSpans(text, start, text.length);
}

export function stripRetrievalWrappers(text: string): string {
  const markdown = markdownCode(text);
  let code: IteratorResult<Range> | undefined;
  const opens = new Map<string, number[]>();
  const removed: Range[] = [];
  const tags = /<(\/?)(hindsight_pages|hindsight_page_refresh|orca_context)(>|\s[^<>]*>)/gi;
  for (const { 0: tag, 1: slash, 2: name, 3: tail, index } of text.matchAll(tags)) {
    if (slash ? tail !== '>' : tail.endsWith('/>')) continue;
    const end = index + tag.length;
    code ??= markdown.next();
    while (!code.done && code.value.end <= index) code = markdown.next();
    if (!code.done && code.value.start < end) continue;

    const key = name.toLowerCase();
    let stack = opens.get(key);
    if (!slash) {
      if (!stack) opens.set(key, (stack = []));
      stack.push(index);
      continue;
    }
    let start = stack?.pop();
    if (start === undefined) continue;
    while (removed.length && removed[removed.length - 1].end > start)
      start = Math.min(start, removed.pop()!.start);
    removed.push({ start, end });
  }
  const parts: string[] = [];
  let start = 0;
  for (const range of removed) {
    parts.push(text.slice(start, range.start));
    start = range.end;
  }
  parts.push(text.slice(start));
  return parts.join('');
}
