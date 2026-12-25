"""GAIA official-style scorer.

Port of the normalization + match rules used by the GAIA scorer
(huggingface.co/gaia-benchmark). Keep semantics faithful to comparability;
do NOT add homegrown fuzzy matching. If the grader is wrong on a specific
task, record the raw answer and flag it for manual review rather than
loosening the scorer.
"""
from __future__ import annotations

import re
import string


_DROP_PUNCT = str.maketrans("", "", string.punctuation)


def _as_float(s: str) -> float | None:
    try:
        return float(s)
    except ValueError:
        return None


def _answer_as_number(s: str) -> float:
    # GAIA drops $, % and commas from the answer; anything still not a number
    # becomes inf, as in the official scorer.
    n = _as_float(s.replace("$", "").replace("%", "").replace(",", ""))
    return float("inf") if n is None else n


def _normalize_text(s: str, drop_punct: bool = True) -> str:
    s = re.sub(r"\s", "", s).lower()
    return s.translate(_DROP_PUNCT) if drop_punct else s


def score(predicted: str, gold: str) -> tuple[bool, str]:
    """Return (is_correct, reason). Reason helps debug false-fails."""
    if predicted is None:
        return False, "predicted is None"
    if gold is None or gold == "":
        return False, "gold is empty"

    p_raw, g_raw = str(predicted), str(gold)
    if not p_raw.strip():
        return False, "predicted is empty"

    # Numeric answers: exact float equality
    g_num = _as_float(g_raw)
    if g_num is not None:
        if _answer_as_number(p_raw) == g_num:
            return True, "numeric-match"
        return False, f"numeric-mismatch pred={p_raw} gold={g_raw}"

    # List answers: same length, compared item by item in order
    if "," in g_raw or ";" in g_raw:
        p_list, g_list = re.split(r"[,;]", p_raw), re.split(r"[,;]", g_raw)
        if len(p_list) != len(g_list):
            return False, f"list-length-mismatch pred={len(p_list)} gold={len(g_list)}"
        for i, (p, g) in enumerate(zip(p_list, g_list)):
            g_item = _as_float(g)
            if g_item is not None:
                ok = _answer_as_number(p) == g_item
            else:
                ok = _normalize_text(p, drop_punct=False) == _normalize_text(g, drop_punct=False)
            if not ok:
                return False, f"list-mismatch at item {i}: pred={p!r} gold={g!r}"
        return True, "list-match"

    # String normalized match
    if _normalize_text(p_raw) == _normalize_text(g_raw):
        return True, "string-match"
    return False, f"string-mismatch norm_pred='{_normalize_text(p_raw)}' norm_gold='{_normalize_text(g_raw)}'"


def extract_final_answer(text: str) -> str:
    """Pull the final-answer span from the agent's raw text.

    Convention: the agent is instructed to end with 'Answer: <value>' on its
    own line. Fall back to the last non-empty line if that pattern isn't
    present.
    """
    if not text:
        return ""
    for line in reversed(text.splitlines()):
        s = line.strip()
        if not s:
            continue
        m = re.match(r"(?i)^(?:final\s+answer|answer)\s*[:\-]\s*(.+)$", s)
        if m:
            return m.group(1).strip().strip('"').strip("'")
    for line in reversed(text.splitlines()):
        s = line.strip()
        if s:
            return s
    return ""
