import type { DialogReader, ReaderContext } from "./registry.ts";
import {
  ANSI_RE,
  type AgyAsk,
  type AnswerStep,
  KEY,
  type NumberedRow,
  type ParsedPrompt,
  cleanLine,
  findLastIndex,
  finishPrompt,
  isDivider,
  keySteps,
  navigationKeys,
  normalizeText,
  sequentialRows,
} from "./shared.ts";

const QUESTION_HEADER_RE = /^Question\s+(\d+)\/(\d+):\s*(.*)$/i;
const AGY_OPTION_RE = /^\s*([›>❯])?\s*(\d+)\.\s+(?:\[([ xX✓✔])\]\s+)?(.*)$/;
const WRITE_IN_LABEL_RE = /^(?:write-in(?:\.{3})?|other|type your own answer)$/i;
const YOUR_ANSWER_RE = /^Your answer:\s*(.*)$/i;

/**
 * AGY AskQuestionModel footer/legend lines: key legends such as
 * "↑/↓ Navigate · Enter Submit · Esc Dismiss", "↑/↓ Navigate · → Next · enter Select · esc Skip",
 * "Space Toggle · ↑/↓ Navigate · Enter Submit · Esc Dismiss", "Enter Confirm · Esc Dismiss",
 * "↑/↓ · Enter · Esc".
 * Must NEVER match AGY's normal working status bar ("esc to cancel   Gemini 4 Neon · xhigh").
 */
const AGY_FOOTER_RE = /^(?!esc to cancel\b)(?:(?:↑\/↓|↑↓|←\/→|→|\benter\b|\bspace\b)\s+(?:navigate|select|confirm|submit|toggle|next|back|skip)\b.*(?:\besc\b|\benter\b|\bnavigate\b|\bselect\b|\bsubmit\b|\bconfirm\b|\bskip\b|\bdismiss\b)|(?:↑\/↓|↑↓|←\/→|enter|esc|space|tab)(?:\s*[·|/]\s*(?:↑\/↓|↑↓|←\/→|enter|esc|space|tab|navigate|select|confirm|submit|toggle|dismiss|cancel|next|back|skip))+)$/i;

/** AGY bottom status bar or chat noise that can sit below or above the question. */
const AGY_CHROME_RE = /^(?:Orchestrator\s*·|ctrl\+o\b|esc to cancel\b|Tab to (?:expand|collapse)\b|\?\s+for shortcuts\b|[•●]\s+\[\d{2}:\d{2}:\d{2}\])/i;
const AGY_ACTION_BAR_RE = /^(?:\[?\s*(?:submit|skip|next|back|cancel|dismiss)\s*\]?(?:\s+[·|]?\s*|\s+))+$/i;
const AGY_SPINNER_RE = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣿]\s*\S/u;
const AGY_COMPOSER_LINE_RE = /^>\s*$/;
const CHAT_NOISE_RE = /^(?:[•●▸▾]\s+\w+\(|\(ctrl\+o to expand\)|\d+(?:\.\d+)?[kKmM]?\s+in\s*\||>\s+(?!\d+\.\s)|>\s*$|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣿]\s*\S)/iu;

function isFooterOrChrome(line: string): boolean {
  const cleaned = cleanLine(line);
  if (!cleaned) return false;
  return AGY_CHROME_RE.test(cleaned) || AGY_FOOTER_RE.test(cleaned) || AGY_ACTION_BAR_RE.test(cleaned);
}

function shortStepLabel(question: string, index: number): string {
  const bracket = /^\[([^\]]+)\]/.exec(question.trim());
  if (bracket?.[1]) return bracket[1].trim();
  const compact = normalizeText(question);
  return compact.length <= 28 ? compact : `${compact.slice(0, 27).trimEnd()}…`;
}

function questionMatches(screenQuestion: string, askQuestion: string): boolean {
  const a = normalizeText(screenQuestion).toLowerCase();
  const b = normalizeText(askQuestion).toLowerCase();
  if (!a || !b) return false;
  if (a === b || b.startsWith(a) || a.startsWith(b)) return true;
  const prefix = a.slice(0, Math.min(32, a.length));
  return prefix.length >= 12 && b.includes(prefix);
}

function parseAgyOptionRows(lines: string[], start: number, end: number): { rows: NumberedRow[]; hasCheckboxes: boolean } | null {
  const rows: NumberedRow[] = [];
  let hasCheckboxes = false;
  for (let index = start; index < end; index += 1) {
    const raw = lines[index]!.replace(ANSI_RE, "");
    const trimmed = raw.trim();
    if (!trimmed) {
      // A blank line inside or after the option block followed by more non-empty lines means
      // later transcript output follows this list — never swallow subsequent turns into an option.
      if (rows.length > 0 && lines.slice(index + 1, end).some((l) => Boolean(cleanLine(l)))) return null;
      continue;
    }
    if (isDivider(trimmed)) {
      if (rows.length > 0) return null;
      continue;
    }
    if (isFooterOrChrome(trimmed) || YOUR_ANSWER_RE.test(trimmed)) continue;
    const match = trimmed.match(AGY_OPTION_RE);
    if (match) {
      const checkedGlyph = match[3];
      if (checkedGlyph !== undefined) hasCheckboxes = true;
      rows.push({
        number: Number.parseInt(match[2]!, 10),
        label: normalizeText(match[4] ?? ""),
        selected: Boolean(match[1]),
        checked: checkedGlyph !== undefined && /[xX✓✔]/.test(checkedGlyph),
        lineIndex: index,
      });
      continue;
    }
    if (CHAT_NOISE_RE.test(trimmed) || AGY_SPINNER_RE.test(trimmed) || AGY_COMPOSER_LINE_RE.test(trimmed)) {
      return null;
    }
    const last = rows.at(-1);
    if (last) {
      last.label = normalizeText(`${last.label} ${cleanLine(raw)}`);
    }
  }
  return { rows, hasCheckboxes };
}

/** How many wrapped continuation lines the last option may span before trailing lines read as later chat output. */
const MAX_LAST_OPTION_WRAP_LINES = 3;

export function parseAgyQuestion(screen: string, ctx?: ReaderContext): ParsedPrompt | null {
  const rawLines = screen.replace(ANSI_RE, "").split(/\r?\n/u);
  let end = rawLines.length;
  while (end > 0 && !cleanLine(rawLines[end - 1]!)) end -= 1;
  if (end === 0) return null;

  // Strip trailing AGY chrome / footer lines from the bottom of the screen.
  // Keep chrome strictly distinct from interactive modal footers so "esc to cancel   Gemini ..."
  // on a normal working turn never sets footerMatched.
  let footerMatched = false;
  let bodyEnd = end;
  while (bodyEnd > 0) {
    const cleaned = cleanLine(rawLines[bodyEnd - 1]!);
    if (!cleaned || isDivider(cleaned)) {
      bodyEnd -= 1;
      continue;
    }
    if (AGY_CHROME_RE.test(cleaned)) {
      bodyEnd -= 1;
      continue;
    }
    if (AGY_FOOTER_RE.test(cleaned)) {
      footerMatched = true;
      bodyEnd -= 1;
      continue;
    }
    if (AGY_ACTION_BAR_RE.test(cleaned)) {
      bodyEnd -= 1;
      continue;
    }
    break;
  }

  let editingWriteIn = false;
  if (bodyEnd > 0 && YOUR_ANSWER_RE.test(cleanLine(rawLines[bodyEnd - 1]!))) {
    editingWriteIn = true;
    bodyEnd -= 1;
    while (bodyEnd > 0 && (!cleanLine(rawLines[bodyEnd - 1]!) || isDivider(rawLines[bodyEnd - 1]!))) bodyEnd -= 1;
  }

  if (bodyEnd === 0) return null;

  // If the live screen ends in AGY's normal chat composer (`>`), a user prompt (`> ...`),
  // a tool call (`● Bash(...)`), token stats (`2.4k in | ...`), or an active spinner (`⣿ Running command...` / `⣿ Loading...`),
  // there is no active Question modal at the bottom of the screen.
  const bottomLine = cleanLine(rawLines[bodyEnd - 1]!);
  if (CHAT_NOISE_RE.test(bottomLine) || AGY_SPINNER_RE.test(bottomLine) || AGY_COMPOSER_LINE_RE.test(bottomLine)) {
    return null;
  }

  // Locate the last contiguous numbered option block (1..N) ending at or before bodyEnd.
  const lastNumbered = findLastIndex(rawLines.slice(0, bodyEnd), (line) => AGY_OPTION_RE.test(cleanLine(line)));
  if (lastNumbered < 0) return null;

  // Reject numbered lists followed by later chat turns, dividers, spinners, tool calls, or excessive trailing prose.
  let trailingWrapLines = 0;
  for (let i = lastNumbered + 1; i < bodyEnd; i += 1) {
    const cleaned = cleanLine(rawLines[i]!);
    if (!cleaned || isDivider(cleaned)) {
      // Any non-empty line after a blank line or divider below the last option means later output follows.
      if (rawLines.slice(i + 1, bodyEnd).some((l) => Boolean(cleanLine(l)))) return null;
      continue;
    }
    if (CHAT_NOISE_RE.test(cleaned) || AGY_SPINNER_RE.test(cleaned) || AGY_COMPOSER_LINE_RE.test(cleaned)) {
      return null;
    }
    trailingWrapLines += 1;
    if (trailingWrapLines > MAX_LAST_OPTION_WRAP_LINES) return null;
  }

  // Find the `1.` start of this numbered block, stopping at a Question header, divider, or blank gap.
  let blockStart = lastNumbered;
  while (blockStart > 0) {
    const prev = cleanLine(rawLines[blockStart - 1]!);
    if (!prev || isDivider(prev) || QUESTION_HEADER_RE.test(prev) || CHAT_NOISE_RE.test(prev)) break;
    // Stop if the previous line is a question line (ends with ?) above option 1.
    const curMatch = cleanLine(rawLines[blockStart]!).match(AGY_OPTION_RE);
    if (curMatch && Number.parseInt(curMatch[2]!, 10) === 1 && !AGY_OPTION_RE.test(prev)) break;
    blockStart -= 1;
  }
  while (blockStart < bodyEnd && !AGY_OPTION_RE.test(cleanLine(rawLines[blockStart]!))) blockStart += 1;
  if (blockStart >= bodyEnd) return null;

  const parsedRows = parseAgyOptionRows(rawLines, blockStart, bodyEnd);
  if (parsedRows === null) return null;
  const { rows, hasCheckboxes } = parsedRows;
  if (!sequentialRows(rows) || rows.length < 2) return null;

  // Genuine AGY interactive prompts highlight exactly one active option with a cursor glyph (`›`, `❯`, or `>`).
  // Plain markdown numbered lists (`1. ... 2. ...`) have zero cursor markers and must never hijack the composer.
  const selectedRows = rows.filter((row) => row.selected).length;
  if (selectedRows !== 1) return null;

  // Require a genuine interactive selection footer or Write-in editor unless we have both `Question X/Y:` and Write-in/checkboxes.
  if (ctx?.working && !footerMatched && !editingWriteIn) return null;

  const lastIsWriteIn = WRITE_IN_LABEL_RE.test(rows.at(-1)!.label);

  // Locate the question header right above option 1.
  let stepIndex = 0;
  let totalSteps = 1;
  let question = "";
  const searchTop = Math.max(0, blockStart - 16);
  let headerLine = -1;
  for (let i = blockStart - 1; i >= searchTop; i -= 1) {
    const cleaned = cleanLine(rawLines[i]!);
    if (!cleaned || isDivider(cleaned)) {
      if (headerLine >= 0) break;
      continue;
    }
    if (CHAT_NOISE_RE.test(cleaned)) break;
    const qMatch = QUESTION_HEADER_RE.exec(cleaned);
    if (qMatch) {
      stepIndex = Math.max(0, Number.parseInt(qMatch[1]!, 10) - 1);
      totalSteps = Math.max(1, Number.parseInt(qMatch[2]!, 10));
      headerLine = i;
      break;
    }
  }

  if (headerLine >= 0) {
    const parts: string[] = [];
    for (let i = headerLine; i < blockStart; i += 1) {
      const cleaned = cleanLine(rawLines[i]!);
      if (!cleaned || isDivider(cleaned)) continue;
      if (i === headerLine) {
        const qMatch = QUESTION_HEADER_RE.exec(cleaned);
        if (qMatch?.[3]) parts.push(qMatch[3]);
      } else {
        parts.push(cleaned);
      }
    }
    question = normalizeText(parts.join(" "));
  } else {
    // Without `Question X/Y:`, require genuine interactive AGY footer/Write-in/checkboxes so prose lists never trigger.
    if (!footerMatched && !editingWriteIn && !hasCheckboxes) return null;
    if (!footerMatched && !lastIsWriteIn && !hasCheckboxes) return null;
    const parts: string[] = [];
    for (let i = blockStart - 1; i >= searchTop; i -= 1) {
      const cleaned = cleanLine(rawLines[i]!);
      if (!cleaned || isDivider(cleaned)) {
        if (parts.length > 0) break;
        continue;
      }
      if (CHAT_NOISE_RE.test(cleaned)) break;
      parts.unshift(cleaned);
    }
    question = normalizeText(parts.join(" ").replace(/^\?\s+/, ""));
  }

  if (!question) return null;

  let options = rows.map((row) => ({
    label: WRITE_IN_LABEL_RE.test(row.label) ? "Write-in" : row.label,
    description: null as string | null,
  }));
  let customOptionIndex = lastIsWriteIn ? options.length - 1 : null;
  let multiSelect = hasCheckboxes;
  let steps: ParsedPrompt["steps"];
  const selectedIndex = Math.max(0, rows.findIndex((row) => row.selected));
  const checkedOptionIndices = rows.flatMap((row, index) => row.checked && index !== customOptionIndex ? [index] : []);

  const ask: AgyAsk | null = ctx?.agyAsk ?? null;
  let callId: string | undefined;
  if (ask) {
    const matched = totalSteps > 1 && ask.questions.length === totalSteps && stepIndex < totalSteps
      ? ask.questions[stepIndex]!
      : totalSteps === 1 && ask.questions.length === 1 && questionMatches(question, ask.questions[0]!.question)
        ? ask.questions[0]!
        : null;
    if (matched) {
      callId = `${ask.call}:${stepIndex}`;
      question = matched.question;
      multiSelect = matched.isMultiSelect;
      options = [
        ...matched.options.map((label) => ({ label, description: null })),
        { label: "Write-in", description: null },
      ];
      customOptionIndex = options.length - 1;
      if (ask.questions.length > 1) {
        steps = ask.questions.map((item, index) => ({
          label: shortStepLabel(item.question, index),
          answered: index < stepIndex,
          current: index === stepIndex,
        }));
      }
    }
  }

  if (!steps && totalSteps > 1) {
    steps = Array.from({ length: totalSteps }, (_, index) => ({
      label: `Question ${index + 1}`,
      answered: index < stepIndex,
      current: index === stepIndex,
    }));
  }

  const title = totalSteps > 1 ? `Question ${stepIndex + 1} of ${totalSteps}` : "Question";
  const optionSteps: AnswerStep[][] = options.map((_, index) =>
    index < 9
      ? [{ text: String(index + 1) }]
      : keySteps([...navigationKeys(index - selectedIndex), KEY.enter]),
  );

  const customSteps = customOptionIndex !== null
    ? (text: string): AnswerStep[] => editingWriteIn
      ? [{ text }, ...keySteps([KEY.enter])]
      : customOptionIndex < 9
        ? [{ text: String(customOptionIndex + 1) }, { text }, ...keySteps([KEY.enter])]
        : [...keySteps([...navigationKeys(customOptionIndex - selectedIndex), KEY.enter]), { text }, ...keySteps([KEY.enter])]
    : undefined;

  const multiSteps = multiSelect
    ? (choices: number[]): AnswerStep[] => {
        const desired = new Set(choices);
        const current = new Set(checkedOptionIndices);
        const toggles = options.flatMap((_, index) =>
          index !== customOptionIndex && desired.has(index) !== current.has(index) ? [index] : [],
        );
        const stepsOut: AnswerStep[] = [];
        let cursor = selectedIndex;
        for (const index of toggles) {
          if (index < 9) {
            stepsOut.push({ text: String(index + 1) });
          } else {
            stepsOut.push(...keySteps([...navigationKeys(index - cursor), KEY.space]));
            cursor = index;
          }
        }
        if (cursor === customOptionIndex) stepsOut.push(...keySteps([KEY.up]));
        stepsOut.push(...keySteps([KEY.enter]));
        return stepsOut;
      }
    : undefined;

  return finishPrompt(
    "agy",
    {
      kind: "question",
      title,
      question,
      body: null,
      options,
      multi_select: multiSelect,
      custom_option_index: customOptionIndex,
      ...(steps ? { steps } : {}),
      ...(multiSelect && checkedOptionIndices.length > 0 ? { default_option_indices: checkedOptionIndices } : {}),
    },
    {
      responder: "agy-question",
      menuLabels: options.map((option) => option.label),
      selectedIndex,
      checkedOptionIndices,
      customMenuIndex: customOptionIndex,
      rejectWithEscapeIndex: null,
      optionSteps,
      ...(customSteps ? { customSteps } : {}),
      ...(multiSteps ? { multiSteps } : {}),
    },
    callId ? { call: callId } : {},
  );
}

export const agyQuestionReader: DialogReader = {
  id: "agy-question",
  agents: ["agy"],
  priority: 10,
  reread: "none",
  list: "none",
  parse: (screen, ctx) => parseAgyQuestion(screen, ctx),
};

export const readers: readonly DialogReader[] = [agyQuestionReader];
