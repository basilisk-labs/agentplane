import { parse as parseYaml } from "yaml";
import { isRecord, isStringArray } from "../types/guards.js";
import { getTaskDocContract, TASK_DOC_SECTION_ORDER } from "./task-doc-contract.js";
import { parseDocSections, renderTaskDocFromSections, setMarkdownSection } from "./task-doc.js";
import {
  isTaskTokenUsageRenderInput,
  renderTaskTokenUsageBody,
} from "./task-token-usage-render.js";

function normalizeCanonicalSections(
  value: unknown,
  docVersion: unknown = 3,
): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const allowedSections = new Set(getTaskDocContract(docVersion).sections);
  const out: Record<string, string> = {};
  for (const [title, text] of Object.entries(value)) {
    const normalizedTitle = title.trim();
    if (!normalizedTitle || typeof text !== "string") continue;
    if (!allowedSections.has(normalizedTitle)) continue;
    out[normalizedTitle] = text.replaceAll("\r\n", "\n").trimEnd();
  }
  return Object.keys(out).length > 0 ? out : null;
}

function frontmatterForRender(frontmatter: Record<string, unknown>): Record<string, unknown> {
  const sections = normalizeCanonicalSections(frontmatter.sections, frontmatter.doc_version);
  if (!sections) return frontmatter;
  return { ...frontmatter, sections };
}

function orderedKeys(
  value: Record<string, unknown>,
  preferredKeyOrder: readonly string[] | null,
): string[] {
  const keys = Object.keys(value);
  const ordered: string[] = [];

  if (preferredKeyOrder) {
    for (const k of preferredKeyOrder) if (k in value) ordered.push(k);
  }
  const remaining = keys.filter((k) => !ordered.includes(k)).toSorted((a, b) => a.localeCompare(b));
  ordered.push(...remaining);
  return ordered;
}

export type ParsedTaskReadme = {
  frontmatter: Record<string, unknown>;
  body: string;
};

function stripLeadingFrontmatterBlocks(body: string): string {
  let next = body.replaceAll("\r\n", "\n");
  while (true) {
    const trimmed = next.replace(/^\n+/, "");
    if (!trimmed.startsWith("---\n")) break;
    const end = trimmed.indexOf("\n---\n", 4);
    if (end === -1) break;
    next = trimmed.slice(end + 5);
  }
  return next;
}

function splitFrontmatter(markdown: string): { frontmatterText: string | null; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!match) return { frontmatterText: null, body: markdown };
  const body = stripLeadingFrontmatterBlocks(markdown.slice(match[0].length));
  return { frontmatterText: match[1] ?? null, body };
}

// Reuse only decoding. Each reader still observes the file and validates its own copy.
const recentFrontmatter = new Map<string, Record<string, unknown>>();
const maxCachedReadmes = 8;
const maxCachedCharacters = 256 * 1024;

// Explicit YAML tags can produce Buffer or other values whose prototype would
// change under structuredClone. Walk aliases only once, including cycles.
function hasPlainValues(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value !== "object" || seen.has(value)) return true;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return false;
  seen.add(value);
  return Object.values(value).every((item) => hasPlainValues(item, seen));
}

export function parseTaskReadme(markdown: string): ParsedTaskReadme {
  const { frontmatterText, body } = splitFrontmatter(markdown);
  if (frontmatterText == null) {
    throw new Error("Task README is missing YAML frontmatter");
  }

  const cacheable = markdown.length <= maxCachedCharacters;
  const cached = cacheable ? recentFrontmatter.get(frontmatterText) : undefined;
  if (cached) return { frontmatter: structuredClone(cached), body };

  const parsed = parseYaml(frontmatterText) as unknown;
  if (!isRecord(parsed)) {
    throw new TypeError("Task README frontmatter must be a YAML mapping");
  }

  if (cacheable && hasPlainValues(parsed)) {
    if (recentFrontmatter.size >= maxCachedReadmes) {
      recentFrontmatter.delete(recentFrontmatter.keys().next().value!);
    }
    recentFrontmatter.set(frontmatterText, structuredClone(parsed));
  }
  return { frontmatter: parsed, body };
}

function renderScalar(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  throw new TypeError(`Unsupported scalar type: ${typeof value}`);
}

const MULTILINE_FRIENDLY_KEYS = new Set([
  "description",
  "body",
  "note",
  "message",
  "result_summary",
]);

function shouldDecodeEscapedNewlines(value: string): boolean {
  const escapedDoubleNewline =
    value.includes(String.raw`\n\n`) || value.includes(String.raw`\r\n\r\n`);
  const escapedNewlineMatches = value.match(/\\n/g) ?? [];
  return escapedDoubleNewline || escapedNewlineMatches.length >= 2;
}

function normalizeReadableMultilineString(key: string, value: string): string {
  let next = value.replaceAll("\r\n", "\n");
  if (MULTILINE_FRIENDLY_KEYS.has(key) && shouldDecodeEscapedNewlines(next)) {
    next = next.replaceAll(String.raw`\r\n`, "\n").replaceAll(String.raw`\n`, "\n");
  }
  return next;
}

function renderBlockScalar(key: string, value: string, indent: string): string[] {
  const normalized = normalizeReadableMultilineString(key, value);
  const lines = normalized.split("\n");
  return [
    `${indent}${key}: |-`,
    ...lines.map((line) => {
      const trimmed = line.trimEnd();
      return trimmed ? `${indent}  ${trimmed}` : "";
    }),
  ];
}

function renderFlowSeq(value: unknown[], preserveStrings = false): string {
  if (preserveStrings) return JSON.stringify(value);
  const parts = value
    .filter((v) => v !== undefined)
    .map((v) => {
      if (Array.isArray(v)) return renderFlowSeq(v);
      if (isRecord(v))
        return `{ ${orderedKeys(v, null)
          .filter((k) => v[k] !== undefined)
          .map((k) => `${k}: ${renderScalar(v[k])}`)
          .join(", ")} }`;
      return renderScalar(v);
    });
  return `[${parts.join(", ")}]`;
}

function renderMapLines(
  value: Record<string, unknown>,
  indent: string,
  preferredKeyOrder: readonly string[] | null,
  preserveStrings = false,
): string[] {
  const keys = orderedKeys(value, preferredKeyOrder);
  const lines: string[] = [];
  for (const k of keys) {
    const v = value[k];
    if (v === undefined) continue;
    lines.push(...renderValueLines(k, v, indent, preserveStrings));
  }
  return lines;
}

function renderValueLines(
  key: string,
  value: unknown,
  indent: string,
  preserveStrings = false,
): string[] {
  if (value === undefined) return [];
  if (typeof value === "string") {
    // Native extensions contain hash-bound values, not presentation text.
    if (preserveStrings) return [`${indent}${key}: ${renderScalar(value)}`];
    const normalized = normalizeReadableMultilineString(key, value);
    if (normalized.includes("\n")) return renderBlockScalar(key, normalized, indent);
    return [`${indent}${key}: ${renderScalar(normalized)}`];
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return [`${indent}${key}: []`];

    if (isStringArray(value)) {
      return [`${indent}${key}:`, ...value.map((item) => `${indent}  - ${renderScalar(item)}`)];
    }

    const allObjects = value.every((v) => isRecord(v));
    if (!allObjects) return [`${indent}${key}: ${renderFlowSeq(value, preserveStrings)}`];

    return [
      `${indent}${key}:`,
      ...value.flatMap((item) => {
        if (!isRecord(item)) throw new TypeError("Expected an object item in YAML sequence");
        const preferred =
          key === "comments"
            ? (["author", "body"] as const)
            : key === "events"
              ? (["type", "at", "author", "from", "to", "state", "note", "body"] as const)
              : null;
        const itemLines = renderMapLines(item, `${indent}    `, preferred, preserveStrings);
        if (itemLines.length === 0) return [`${indent}  - {}`];
        return [`${indent}  -`, ...itemLines];
      }),
    ];
  }

  if (isRecord(value)) {
    const preferred =
      key === "origin"
        ? ([
            "system",
            "issue_id",
            "url",
            "recipe_id",
            "scenario_id",
            "recipe_version",
            "run_id",
          ] as const)
        : key === "plan_approval"
          ? (["state", "updated_at", "updated_by", "note"] as const)
          : key === "verification"
            ? (["state", "updated_at", "updated_by", "note"] as const)
            : key === "quality_review"
              ? ([
                  "state",
                  "provenance",
                  "updated_at",
                  "updated_by",
                  "note",
                  "evaluated_sha",
                  "review_identity_digest",
                  "evidence_refs",
                  "findings",
                ] as const)
              : key === "runner"
                ? ([
                    "run_id",
                    "status",
                    "adapter_id",
                    "mode",
                    "updated_at",
                    "started_at",
                    "ended_at",
                    "exit_code",
                    "target",
                    "summary",
                    "output_paths",
                    "stdout_summary",
                    "stderr_summary",
                    "metrics",
                  ] as const)
                : key === "target"
                  ? (["kind", "task_id", "recipe_id", "scenario_id"] as const)
                  : key === "metrics"
                    ? ([
                        "duration_ms",
                        "stdout_bytes",
                        "stderr_bytes",
                        "output_last_message_bytes",
                      ] as const)
                    : key === "commit"
                      ? (["hash", "message"] as const)
                      : key === "sections"
                        ? TASK_DOC_SECTION_ORDER
                        : null;
    const inner = renderMapLines(value, `${indent}  `, preferred, preserveStrings);
    if (inner.length === 0) return [`${indent}${key}: {}`];
    return [`${indent}${key}:`, ...inner];
  }

  return [`${indent}${key}: ${renderScalar(value)}`];
}

export function renderTaskFrontmatter(frontmatter: Record<string, unknown>): string {
  const preferredKeyOrder = [
    "id",
    "title",
    "result_summary",
    "risk_level",
    "breaking",
    "status",
    "priority",
    "owner",
    "revision",
    "created_at",
    "created_by",
    "origin",
    "depends_on",
    "tags",
    "task_kind",
    "mutation_scope",
    "risk_flags",
    "verify",
    "plan_approval",
    "verification",
    "quality_review",
    "runner",
    "token_usage",
    "execution_route",
    "execution_contract",
    "commit",
    "comments",
    "events",
    "doc_version",
    "doc_updated_at",
    "doc_updated_by",
    "description",
    "sections",
    "extensions",
    "id_source",
    "dirty",
  ] as const;

  const ordered = orderedKeys(frontmatter, preferredKeyOrder);

  const lines: string[] = [];
  for (const k of ordered) {
    const value = frontmatter[k];
    if (value === undefined) continue;
    lines.push(...renderValueLines(k, value, "", k === "extensions"));
  }

  return `---\n${lines.join("\n")}\n---\n`;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function normalizeMarkdownBody(value: string): string {
  return value.replaceAll("\r\n", "\n").trim();
}

function canonicalTaskDocSectionTitles(docVersion: unknown): Set<string> {
  return new Set(getTaskDocContract(docVersion).sections);
}

function containsCanonicalTaskDocHeading(body: string, docVersion: unknown): boolean {
  return [...canonicalTaskDocSectionTitles(docVersion)].some((title) => {
    const escaped = escapeRegExp(title);
    return new RegExp(String.raw`^##\s+${escaped}\s*$`, "imu").test(body);
  });
}

function isCanonicalTaskDocSection(title: string, canonicalTitles: ReadonlySet<string>): boolean {
  return canonicalTitles.has(title);
}

function canonicalSectionsFromBody(body: string, docVersion: unknown): Record<string, string> {
  const canonicalTitles = canonicalTaskDocSectionTitles(docVersion);
  const parsed = parseDocSections(body);
  const out: Record<string, string> = {};
  for (const key of parsed.order) {
    const section = parsed.sections.get(key);
    if (!section || !isCanonicalTaskDocSection(section.title, canonicalTitles)) continue;
    out[section.title] = section.lines.join("\n").trimEnd();
  }
  return out;
}

function mergeCanonicalSectionsWithBody(
  canonicalSections: Record<string, string>,
  body: string,
  docVersion: unknown,
): Record<string, string> {
  const bodySections = canonicalSectionsFromBody(body, docVersion);
  if (Object.keys(bodySections).length === 0) return canonicalSections;
  return { ...bodySections, ...canonicalSections };
}

function pushContextSection(
  lines: string[],
  section: { title: string; lines: string[] },
  canonicalTitles: ReadonlySet<string>,
): void {
  if (isCanonicalTaskDocSection(section.title, canonicalTitles)) return;
  lines.push(`## ${section.title}`, "");
  const sectionText = section.lines.join("\n").trim();
  if (sectionText) lines.push(...sectionText.split("\n"));
  lines.push("");
}

function firstMarkdownSectionOffset(body: string): number {
  let lineStart = 0;
  while (lineStart < body.length) {
    const newline = body.indexOf("\n", lineStart);
    const lineEnd = newline === -1 ? body.length : newline;
    const line = body.slice(lineStart, lineEnd).replaceAll("\r", "");
    const trimmedStart = line.trimStart();
    if (trimmedStart.startsWith("##") && trimmedStart[2] === " ") return lineStart;
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  return -1;
}

function renderContextSections(body: string, docVersion: unknown): string {
  const canonicalTitles = canonicalTaskDocSectionTitles(docVersion);
  const preambleEnd = firstMarkdownSectionOffset(body);
  const preamble = preambleEnd === -1 ? body : body.slice(0, preambleEnd);
  const parsed = parseDocSections(body);
  const lines: string[] = [];
  const preambleText = preamble.trimEnd();
  if (preambleText) {
    lines.push(...preambleText.replaceAll("\r\n", "\n").split("\n"), "");
  }
  for (const key of parsed.order) {
    const section = parsed.sections.get(key);
    if (section) pushContextSection(lines, section, canonicalTitles);
  }
  return lines.join("\n").trimEnd();
}

export function taskReadmeDocBody(frontmatter: Record<string, unknown>, body: string): string {
  const canonicalSections = normalizeCanonicalSections(
    frontmatter.sections,
    frontmatter.doc_version,
  );
  return canonicalSections
    ? renderTaskDocFromSections(
        mergeCanonicalSectionsWithBody(canonicalSections, body, frontmatter.doc_version),
      )
    : body;
}

function renderContextualBody(frontmatter: Record<string, unknown>, body: string): string {
  const canonicalSections = normalizeCanonicalSections(
    frontmatter.sections,
    frontmatter.doc_version,
  );
  if (!canonicalSections) return body;

  const normalizedBody = normalizeMarkdownBody(body);
  const renderedCanonicalBody = normalizeMarkdownBody(
    renderTaskDocFromSections(
      mergeCanonicalSectionsWithBody(canonicalSections, body, frontmatter.doc_version),
    ),
  );
  if (!normalizedBody) return renderedCanonicalBody;

  if (containsCanonicalTaskDocHeading(body, frontmatter.doc_version)) {
    const parsed = parseDocSections(body);
    const canonicalTitles = canonicalTaskDocSectionTitles(frontmatter.doc_version);
    const hasNonCanonicalSection = parsed.order.some((key) => {
      const section = parsed.sections.get(key);
      return section ? !isCanonicalTaskDocSection(section.title, canonicalTitles) : false;
    });
    if (!hasNonCanonicalSection) return renderedCanonicalBody;
    const extra = renderContextSections(body, frontmatter.doc_version);
    return extra ? `${renderedCanonicalBody}\n\n${extra}` : renderedCanonicalBody;
  }

  if (normalizedBody === renderedCanonicalBody) return renderedCanonicalBody;
  return body;
}

export function renderTaskReadme(frontmatter: Record<string, unknown>, body: string): string {
  const renderedFrontmatter = frontmatterForRender(frontmatter);
  const contextualBody = renderContextualBody(frontmatter, body);
  const tokenUsage = frontmatter.token_usage;
  const renderedBody =
    frontmatter.status === "DONE" && isTaskTokenUsageRenderInput(tokenUsage)
      ? setMarkdownSection(contextualBody, "Token Usage", renderTaskTokenUsageBody(tokenUsage))
          .replace(/^\n+/u, "")
          .trimEnd()
      : contextualBody;
  return `${renderTaskFrontmatter(renderedFrontmatter)}${renderedBody}`;
}
