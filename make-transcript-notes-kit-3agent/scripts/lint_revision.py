#!/usr/bin/env python3
"""Lint a BitsNotes revision sheet (`<LecturePrefix>_notes_revision.json`).

Usage:
    python scripts/lint_revision.py path/to/sheet_revision.json
    python scripts/lint_revision.py path/to/sheet_revision.json --notes path/to/sheet.html

Exit code 0 = pass (warnings allowed). Exit code 1 = at least one FAIL.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

BANNED_PHRASES = [
    "in this lecture",
    "in this section",
    "we will",
    "we'll",
    "let us",
    "let's",
    "think of it like",
    "imagine that",
    "as discussed",
    "as we saw",
    "it can be shown",
    "it follows that",
    "for example",
    "for instance",
    "the professor",
    "the lecturer",
    "student asked",
    "this will be asked",
    "exam tip",
    "exam note",
    "enriched",
    "dense draft",
    "agent 1",
    "agent 2",
    "agent 3",
    "agent 4",
]

STOPWORDS = {
    "the", "and", "for", "with", "that", "this", "from", "into", "when", "then",
    "than", "have", "has", "are", "was", "were", "will", "would", "should",
    "could", "can", "may", "might", "must", "not", "but", "its", "their",
    "there", "these", "those", "which", "where", "while", "your", "you",
    "each", "every", "same", "only", "also", "such", "more", "most", "less",
    "least", "other", "another", "about", "above", "below", "over", "under",
    "between", "within", "without", "using", "used", "use", "used", "does",
    "doing", "done", "being", "been", "because", "therefore", "however",
    "called", "known", "given", "take", "takes", "taken", "make", "makes",
    "made", "need", "needs", "needed", "one", "two", "three", "four", "five",
    "first", "second", "third", "next", "last", "value", "values",
}

HTML_TAG_RE = re.compile(r"<[a-zA-Z/][^>]*>")
MARKDOWN_RE = re.compile(r"(\*\*|__|`|^#{1,6}\s)", re.MULTILINE)
EMOJI_RE = re.compile(r"[\U0001F000-\U0001FAFF\u2600-\u27BF]")
WORD_RE = re.compile(r"[A-Za-z][A-Za-z0-9+#.\-]{2,}")


class Report:
    def __init__(self) -> None:
        self.errors: list[str] = []
        self.warnings: list[str] = []

    def fail(self, message: str) -> None:
        self.errors.append(message)

    def warn(self, message: str) -> None:
        self.warnings.append(message)


def words(text: str) -> int:
    return len(re.findall(r"\S+", text or ""))


def iter_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from iter_strings(item)
    elif isinstance(value, dict):
        for item in value.values():
            yield from iter_strings(item)


def strip_html(html: str) -> str:
    text = re.sub(r"<style[\s\S]*?</style>", " ", html, flags=re.I)
    text = re.sub(r"<script[\s\S]*?</script>", " ", text, flags=re.I)
    text = re.sub(r"<svg[\s\S]*?</svg>", " ", text, flags=re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = (
        text.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", '"')
        .replace("&#39;", "'")
    )
    return re.sub(r"\s+", " ", text)


def extract_section_numbers(html: str) -> list[str]:
    """Top-level section numbers from h2 headings (e.g. ['1.1', '1.2'])."""
    numbers: list[str] = []
    for match in re.finditer(r"<h2[^>]*>([\s\S]*?)</h2>", html, flags=re.I):
        text = re.sub(r"<[^>]+>", " ", match.group(1))
        text = re.sub(r"\s+", " ", text).strip()
        if re.search(r"exam|question|recap|key industry|prerequisite", text, re.I):
            continue
        number = re.match(r"(\d+\.\d+)\b", text)
        if number and number.group(1) not in numbers:
            numbers.append(number.group(1))
    return numbers


def content_tokens(text: str) -> set[str]:
    return {w for w in WORD_RE.findall(text.lower()) if w not in STOPWORDS}


def check_table(table, index: int, report: Report) -> None:
    if not isinstance(table, dict):
        report.fail(f"items[{index}].table must be an object")
        return
    columns = table.get("columns")
    rows = table.get("rows")
    if not isinstance(columns, list) or not all(isinstance(c, str) and c.strip() for c in columns):
        report.fail(f"items[{index}].table.columns must be a non-empty string array")
        return
    if not 2 <= len(columns) <= 5:
        report.fail(f"items[{index}].table has {len(columns)} columns; expected 2–5")
    if not isinstance(rows, list) or not rows:
        report.fail(f"items[{index}].table.rows must be a non-empty array")
        return
    if len(rows) > 6:
        report.fail(f"items[{index}].table has {len(rows)} rows; expected 1–6")
    for row_index, row in enumerate(rows):
        if not isinstance(row, list):
            report.fail(f"items[{index}].table.rows[{row_index}] must be an array")
            continue
        if len(row) != len(columns):
            report.fail(
                f"items[{index}].table.rows[{row_index}] has {len(row)} cells; expected {len(columns)}"
            )
        for cell in row:
            if not isinstance(cell, str) or not cell.strip():
                report.fail(f"items[{index}].table.rows[{row_index}] has an empty/non-string cell")


def check_math_string(value: str, label: str, report: Report) -> None:
    if "\\(" not in value and "\\[" not in value:
        report.warn(f"{label} has no math delimiters; put plain facts in `facts`")
    if re.search(r"\\\\[\(\[]", value):
        report.fail(f"{label} uses double-escaped LaTeX; write \\( ... \\) in the JSON")


def lint_sheet(
    sheet: dict,
    notes_text: str | None,
    report: Report,
    section_numbers: list[str] | None = None,
) -> None:
    if sheet.get("version") != 1:
        report.fail("version must be 1")

    for field in ("subject", "lecture", "title"):
        value = sheet.get(field)
        if not isinstance(value, str) or not value.strip():
            report.fail(f"{field} must be a non-empty string")

    time_minutes = sheet.get("timeMinutes")
    if not isinstance(time_minutes, int) or not 1 <= time_minutes <= 30:
        report.fail("timeMinutes must be an integer between 1 and 30")

    tldr = sheet.get("tldr")
    if not isinstance(tldr, list) or len(tldr) != 3:
        report.fail("tldr must contain exactly 3 bullets")
    else:
        for index, line in enumerate(tldr):
            if not isinstance(line, str) or not line.strip():
                report.fail(f"tldr[{index}] must be a non-empty string")
            elif words(line) > 22:
                report.fail(f"tldr[{index}] is {words(line)} words; keep it under 18")

    items = sheet.get("items")
    if not isinstance(items, list):
        report.fail("items must be an array")
        return
    if not 4 <= len(items) <= 12:
        report.fail(f"items has {len(items)} cards; expected 4–12")

    total_words = (
        words(" ".join(line for line in tldr if isinstance(line, str)))
        if isinstance(tldr, list)
        else 0
    )
    seen_facts: set[str] = set()
    tier_two = 0

    for index, item in enumerate(items):
        prefix = f"items[{index}]"
        if not isinstance(item, dict):
            report.fail(f"{prefix} must be an object")
            continue

        topic = item.get("topic")
        if not isinstance(topic, str) or not topic.strip():
            report.fail(f"{prefix}.topic must be a non-empty string")
        else:
            total_words += words(topic)

        tier = item.get("tier")
        if tier not in (1, 2):
            report.fail(f"{prefix}.tier must be 1 or 2")
        elif tier == 2:
            tier_two += 1

        facts = item.get("facts")
        if not isinstance(facts, list) or not facts:
            report.fail(f"{prefix}.facts must be a non-empty array")
            continue
        if len(facts) > 8:
            report.fail(f"{prefix}.facts has {len(facts)} bullets; expected 1–8")
        for fact_index, fact in enumerate(facts):
            if not isinstance(fact, str) or not fact.strip():
                report.fail(f"{prefix}.facts[{fact_index}] must be a non-empty string")
                continue
            total_words += words(fact)
            if words(fact) > 28:
                report.fail(f"{prefix}.facts[{fact_index}] is {words(fact)} words; split it")
            elif words(fact) > 20:
                report.warn(f"{prefix}.facts[{fact_index}] is {words(fact)} words; aim for ≤20")
            normalized = re.sub(r"\W+", " ", fact.lower()).strip()
            if normalized in seen_facts:
                report.warn(f"{prefix}.facts[{fact_index}] duplicates an earlier fact")
            seen_facts.add(normalized)

        formulas = item.get("formulas")
        if formulas is not None:
            if not isinstance(formulas, list) or not formulas:
                report.fail(f"{prefix}.formulas must be a non-empty array when present")
            else:
                if len(formulas) > 4:
                    report.fail(f"{prefix}.formulas has {len(formulas)} entries; expected ≤4")
                for formula_index, formula in enumerate(formulas):
                    if not isinstance(formula, str) or not formula.strip():
                        report.fail(f"{prefix}.formulas[{formula_index}] must be a non-empty string")
                        continue
                    total_words += words(formula)
                    check_math_string(formula, f"{prefix}.formulas[{formula_index}]", report)

        table = item.get("table")
        if table is not None:
            check_table(table, index, report)
            if isinstance(table, dict):
                total_words += words(" ".join(str(v) for v in table.get("columns", [])))
                total_words += words(" ".join(str(c) for row in table.get("rows", []) for c in row))

        for field in ("pitfall", "trigger"):
            value = item.get(field)
            if value is not None:
                if not isinstance(value, str) or not value.strip():
                    report.fail(f"{prefix}.{field} must be a non-empty string when present")
                else:
                    total_words += words(value)
                    if words(value) > 32:
                        report.fail(f"{prefix}.{field} is {words(value)} words; keep it under 30")

        check = item.get("check")
        if check is not None:
            if not isinstance(check, dict):
                report.fail(f"{prefix}.check must be an object")
            else:
                q = check.get("q")
                a = check.get("a")
                if not isinstance(q, str) or not q.strip():
                    report.fail(f"{prefix}.check.q must be a non-empty string")
                else:
                    total_words += words(q)
                if not isinstance(a, str) or not a.strip():
                    report.fail(f"{prefix}.check.a must be a non-empty string")
                else:
                    total_words += words(a)

    if section_numbers:
        covered: set[str] = set()
        for item in items:
            if not isinstance(item, dict):
                continue
            topic = item.get("topic")
            if not isinstance(topic, str):
                continue
            match = re.match(r"(\d+\.\d+)", topic.strip())
            if match:
                covered.add(match.group(1))
        missing = [number for number in section_numbers if number not in covered]
        if missing:
            for number in missing:
                report.warn(f"no card cites section {number}")
            if len(missing) / len(section_numbers) > 0.4:
                report.fail(
                    f"{len(missing)} of {len(section_numbers)} major sections are unrepresented"
                )

    if total_words < 220:
        report.fail(f"sheet is only {total_words} words; expected 350–700")
    elif total_words < 350:
        report.warn(f"sheet is {total_words} words; below the 350-word target")
    if total_words > 850:
        report.fail(f"sheet is {total_words} words; hard maximum is 850")
    elif total_words > 800:
        report.warn(f"sheet is {total_words} words; above the 800-word warning line")

    if items and tier_two / len(items) < 0.1:
        report.warn("fewer than 10% of cards are tier 2; triage seems flat")

    expected_minutes = max(2, round(total_words / 120))
    if isinstance(time_minutes, int) and abs(time_minutes - expected_minutes) > 3:
        report.warn(
            f"timeMinutes={time_minutes} but {total_words} words ≈ {expected_minutes} minutes"
        )

    for value in iter_strings(sheet):
        lower = value.lower()
        for phrase in BANNED_PHRASES:
            if phrase in lower:
                report.fail(f"banned teaching phrase found: '{phrase}' in {value[:80]!r}")
        if HTML_TAG_RE.search(value):
            report.fail(f"HTML tag found in string: {value[:80]!r}")
        if MARKDOWN_RE.search(value):
            report.fail(f"markdown syntax found in string: {value[:80]!r}")
        if EMOJI_RE.search(value):
            report.fail(f"emoji found in string: {value[:80]!r}")

    if notes_text:
        notes_tokens = content_tokens(notes_text)
        if notes_tokens:
            for index, item in enumerate(items):
                if not isinstance(item, dict):
                    continue
                facts = item.get("facts") or []
                for fact_index, fact in enumerate(facts):
                    if not isinstance(fact, str):
                        continue
                    tokens = content_tokens(fact)
                    if len(tokens) < 3:
                        continue
                    matched = len(tokens & notes_tokens) / len(tokens)
                    if matched < 0.15:
                        report.fail(
                            f"items[{index}].facts[{fact_index}] is not grounded in the notes "
                            f"(token overlap {matched:.0%}): {fact[:70]!r}"
                        )
                    elif matched < 0.35:
                        report.warn(
                            f"items[{index}].facts[{fact_index}] has low grounding "
                            f"(token overlap {matched:.0%}): {fact[:70]!r}"
                        )


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    parser = argparse.ArgumentParser(description="Lint a BitsNotes revision sheet.")
    parser.add_argument("sheet", help="Path to <LecturePrefix>_notes_revision.json")
    parser.add_argument("--notes", dest="notes", help="Path to the source lecture HTML")
    parser.add_argument("--json", action="store_true", help="Emit a machine-readable report")
    args = parser.parse_args()

    sheet_path = Path(args.sheet)
    report = Report()

    if not sheet_path.exists():
        print(f"FAIL: file not found: {sheet_path}")
        return 1

    try:
        raw = sheet_path.read_text(encoding="utf-8")
        sheet = json.loads(raw)
    except json.JSONDecodeError as error:
        print(f"FAIL: invalid JSON in {sheet_path}: {error}")
        return 1

    if not isinstance(sheet, dict):
        print("FAIL: revision sheet must be a JSON object")
        return 1

    if not re.match(r"^[A-Za-z0-9._-]+_revision\.json$", sheet_path.name):
        report.warn("filename should end with '_revision.json'")

    notes_text = None
    section_numbers: list[str] | None = None
    if args.notes:
        notes_path = Path(args.notes)
        if notes_path.exists():
            notes_html = notes_path.read_text(encoding="utf-8", errors="ignore")
            notes_text = strip_html(notes_html)
            section_numbers = extract_section_numbers(notes_html)
        else:
            report.warn(f"notes file not found; skipping grounding: {notes_path}")

    lint_sheet(sheet, notes_text, report, section_numbers)

    if args.json:
        print(
            json.dumps(
                {
                    "sheet": str(sheet_path),
                    "ok": not report.errors,
                    "errors": report.errors,
                    "warnings": report.warnings,
                },
                indent=2,
            )
        )
    else:
        for message in report.errors:
            print(f"FAIL: {message}")
        for message in report.warnings:
            print(f"WARN: {message}")
        if report.errors:
            print(f"\n{len(report.errors)} failure(s), {len(report.warnings)} warning(s)")
        else:
            print(f"PASS - 0 failures, {len(report.warnings)} warning(s)")
            print(f"Words: check above; file: {sheet_path}")

    return 1 if report.errors else 0


if __name__ == "__main__":
    sys.exit(main())
