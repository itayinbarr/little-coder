"""Tests for gaia_scorer.score against the rules of the official GAIA scorer
(huggingface.co/spaces/gaia-benchmark/leaderboard/blob/main/scorer.py).

Run with:
    python -m pytest benchmarks/test_gaia_scorer.py -v
"""
from __future__ import annotations

import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from gaia_scorer import score  # noqa: E402


CASES = [
    pytest.param("3.0", "3", True, id="number-trailing-zero"),
    pytest.param("$12.50", "12.5", True, id="number-dollar-sign-dropped"),
    pytest.param("45%", "45", True, id="number-percent-sign-dropped"),
    pytest.param("1,234.50", "1234.5", True, id="number-thousands-comma-dropped"),
    pytest.param("1e3", "1000", True, id="number-scientific-notation"),
    pytest.param("-4", "4", False, id="number-sign-matters"),
    pytest.param("12.5", "12.500001", False, id="number-exact-no-tolerance"),
    pytest.param("twelve", "12", False, id="number-non-numeric-answer"),
    pytest.param("12\x1c", "12", False, id="number-answer-padded-with-control-separator"),
    pytest.param("a; b", "a, b", True, id="list-either-separator"),
    pytest.param("b, a", "a, b", False, id="list-order-matters"),
    pytest.param("a, b, c", "a, b", False, id="list-longer-answer"),
    pytest.param("a, b,", "a, b", False, id="list-trailing-separator-adds-item"),
    pytest.param("1.50, 2", "1.5, 2", True, id="list-numeric-items-as-floats"),
    pytest.param("$5, apple", "5, apple", True, id="list-numeric-item-dollar-dropped"),
    pytest.param("5, Apple.", "5, apple", False, id="list-text-items-keep-punctuation"),
    pytest.param("sea gull, owl", "seagull, owl", True, id="list-text-items-ignore-whitespace"),
    pytest.param("the cat, dog", "cat, dog", False, id="list-text-items-keep-articles"),
    pytest.param("SeaGull", "seagull", True, id="text-case-ignored"),
    pytest.param("sea gull", "seagull", True, id="text-inner-whitespace-ignored"),
    pytest.param("Paris!", "paris", True, id="text-punctuation-ignored"),
    pytest.param("Beatles", "The Beatles", False, id="text-articles-kept"),
    pytest.param("an apple", "apple", False, id="text-leading-article-kept"),
    pytest.param("cafe", "café", False, id="text-accents-kept"),
    pytest.param(None, "12", False, id="answer-none"),
    pytest.param("", "abc", False, id="answer-empty"),
    pytest.param("   ", "abc", False, id="answer-whitespace-only"),
    pytest.param("abc", "", False, id="gold-empty"),
    pytest.param("abc", None, False, id="gold-none"),
]


@pytest.mark.parametrize("predicted,gold,expected", CASES)
def test_score_matches_official_gaia_rules(predicted, gold, expected):
    ok, reason = score(predicted, gold)
    assert ok is expected, reason
