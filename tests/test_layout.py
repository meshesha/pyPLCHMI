"""Tests for the graphic layout schema/sanitiser (app/dashboards/layout.py)."""

import os
import re

import pytest

from app.dashboards.layout import (
    MAX_ELEMENTS, SYMBOL_KEYS, LayoutError, empty_layout, referenced_assets, referenced_points, sanitize_layout,
)

REFS = {"point_ids": [1, 2], "asset_ids": [7], "dashboard_ids": [3]}


def clean(elements, canvas=None):
    """Sanitise a layout built from ``elements`` with the default references.

    Args:
        elements: Element list.
        canvas: Optional canvas dict.

    Returns:
        The sanitised layout.
    """
    return sanitize_layout({"canvas": canvas or {}, "elements": elements}, **REFS)


def test_empty_layout_defaults():
    """New layouts have a default canvas and no elements."""
    lay = empty_layout()
    assert lay["canvas"]["width"] == 1600 and lay["elements"] == []


def test_valid_rect_kept():
    """Known properties survive, unknown ones are dropped."""
    out = clean([{"id": "r1", "type": "rect", "x": 10, "y": 20, "w": 100, "h": 50, "label": "Room 1",
                  "fill": "#112233", "evil": "<script>", "point": 1}])
    el = out["elements"][0]
    assert el["id"] == "r1" and el["label"] == "Room 1" and el["fill"] == "#112233" and el["point"] == 1
    assert "evil" not in el


def test_unknown_type_dropped():
    """Elements with unknown types are removed."""
    assert clean([{"type": "iframe"}, {"type": "text"}])["elements"][0]["type"] == "text"


@pytest.mark.parametrize("color,expected", [("#abc", "#abc"), ("#AABBCC", "#AABBCC"), ("none", "none"),
                                            ("red;background:url(x)", "#243040"), ("javascript:1", "#243040")])
def test_colors(color, expected):
    """Only hex colours and none/transparent are accepted."""
    assert clean([{"type": "rect", "fill": color}])["elements"][0]["fill"] == expected


def test_numbers_clamped_and_nan():
    """Numbers are clamped; NaN/garbage fall back to defaults."""
    el = clean([{"type": "rect", "x": 1e9, "w": -5, "opacity": "abc", "rot": float("nan")}])["elements"][0]
    assert el["x"] == 20000 and el["w"] == 1 and el["opacity"] == 1.0 and el["rot"] == 0.0


def test_references_validated():
    """Unknown point/asset/dashboard ids become None."""
    out = clean([
        {"type": "value", "point": 99},
        {"type": "image", "asset": 7},
        {"type": "image", "asset": 8},
        {"type": "rect", "link": 3},
        {"type": "rect", "link": 4},
    ])
    els = out["elements"]
    assert els[0]["point"] is None and els[1]["asset"] == 7 and els[2]["asset"] is None
    assert els[3]["link"] == 3 and els[4]["link"] is None


def test_polyline_points_and_bbox():
    """Pipes need ≥2 valid points; the bounding box is computed."""
    out = clean([
        {"type": "pipe", "points": [[10, 10], [110, 10], [110, 60]]},
        {"type": "pipe", "points": [[1, 1]]},
        {"type": "line", "points": "nope"},
        {"type": "line", "points": [[0, 0], ["a", 1]]},
    ])
    assert len(out["elements"]) == 1
    pipe = out["elements"][0]
    assert (pipe["x"], pipe["y"], pipe["w"], pipe["h"]) == (10, 10, 100, 50)


def test_ids_generated_and_unique():
    """Missing, invalid and duplicate ids are replaced."""
    out = clean([{"type": "text", "id": "a"}, {"type": "text", "id": "a"}, {"type": "text", "id": "bad id!"}, {"type": "text"}])
    ids = [e["id"] for e in out["elements"]]
    assert ids[0] == "a" and len(set(ids)) == 4


def test_choices_and_strings():
    """Choice fields fall back to defaults; strings are truncated."""
    el = clean([{"type": "button", "action": "format_disk", "text": "x" * 500}])["elements"][0]
    assert el["action"] == "toggle" and len(el["text"]) == 100
    sym = clean([{"type": "symbol", "symbol": "unicorn"}])["elements"][0]
    assert sym["symbol"] == "fan"


def test_legacy_alarm_limits_become_colour_rules():
    """The old single alarm range (lo / hi / alarmColor) is converted into colour rules."""
    el = clean([{"type": "value", "lo": "5", "hi": None, "alarmColor": "#00ff00"}])["elements"][0]
    assert "lo" not in el and "hi" not in el and "alarmColor" not in el
    assert el["colorRules"] == [{"op": "lt", "value": 5.0, "to": None, "color": "#00ff00", "bg": "none",
                                 "frame": True, "blink": False}]
    both = clean([{"type": "value", "lo": 0, "hi": 100}])["elements"][0]["colorRules"]
    assert [(r["op"], r["value"], r["color"]) for r in both] == [("lt", 0.0, "#e74c3c"), ("gt", 100.0, "#e74c3c")]
    assert clean([{"type": "value"}])["elements"][0]["colorRules"] == []
    # An explicit (even empty) rule list wins over leftover limits.
    assert clean([{"type": "value", "lo": 5, "colorRules": []}])["elements"][0]["colorRules"] == []


def test_colour_rules_cleaned():
    """Rules keep numbers for numeric conditions and text for the others; bad rules are dropped."""
    rules = clean([{"type": "value", "colorRules": [
        {"op": "between", "value": "10", "to": "20", "color": "#ff0000", "bg": "#000", "frame": 1, "blink": "yes"},
        {"op": "between", "value": "", "to": "5"},
        {"op": "eq", "value": "RUNNING", "color": "javascript:alert(1)"},
        {"op": "contains", "value": "x" * 300},
        {"op": "gt"},                      # no number
        {"op": "gt", "value": "abc"},      # not a number
        {"op": "gt", "value": float("inf")},
        {"op": "drop_table"},
        "junk",
    ]}])["elements"][0]["colorRules"]
    assert rules[0] == {"op": "between", "value": 10.0, "to": 20.0, "color": "#ff0000", "bg": "#000",
                        "frame": True, "blink": True}
    assert (rules[1]["value"], rules[1]["to"]) == (None, 5.0)
    assert rules[2]["value"] == "RUNNING" and rules[2]["color"] == "#e74c3c" and rules[2]["bg"] == "none"
    assert len(rules[3]["value"]) == 100
    assert len(rules) == 4
    many = clean([{"type": "value", "colorRules": [{"op": "eq", "value": str(i)} for i in range(80)]}])
    assert len(many["elements"][0]["colorRules"]) == 50


def test_table_cells_shaped():
    """A table keeps rows x cols cell texts; sizes are limited."""
    el = clean([{"type": "table", "rows": 2, "cols": 3, "cells": [["a", 1, {"x": 1}, "extra"], "bad"]}])["elements"][0]
    assert (el["rows"], el["cols"]) == (2, 3)
    assert el["cells"] == [["a", "1", ""], ["", "", ""]]
    big = clean([{"type": "table", "rows": 1000, "cols": 1000, "cells": [["y" * 900]]}])["elements"][0]
    assert (big["rows"], big["cols"]) == (100, 50) and len(big["cells"]) == 100 and len(big["cells"][0]) == 50
    assert len(big["cells"][0][0]) == 500
    default = clean([{"type": "table"}])["elements"][0]
    assert default["cells"] == [["", "", ""]] * 3 and default["header"] is True


def test_canvas_cleaned():
    """Canvas settings are validated."""
    out = clean([], canvas={"width": 50, "height": 99999, "background": "bad", "backgroundImage": 7, "grid": 0})
    c = out["canvas"]
    assert (c["width"], c["height"], c["background"], c["backgroundImage"], c["grid"]) == (200, 10000, "#1b2129", 7, 1)


@pytest.mark.parametrize("bad", [None, [], "x", {"elements": "no"}])
def test_structure_errors(bad):
    """Non-object layouts and non-list elements raise LayoutError."""
    with pytest.raises(LayoutError):
        sanitize_layout(bad, **REFS)


def test_too_many_elements():
    """The element count is limited."""
    with pytest.raises(LayoutError):
        clean([{"type": "text"}] * (MAX_ELEMENTS + 1))


def test_referenced_helpers():
    """Asset and point references are collected."""
    lay = clean([{"type": "image", "asset": 7}, {"type": "value", "point": 2}], canvas={"backgroundImage": 7})
    assert referenced_assets(lay) == {7}
    assert referenced_points(lay) == {2}


def test_symbol_keys_match_javascript():
    """Python SYMBOL_KEYS and the JS symbol library define the same symbols."""
    path = os.path.join(os.path.dirname(__file__), "..", "app", "static", "js", "hmi-symbols.js")
    with open(path, encoding="utf-8") as fh:
        js = fh.read()
    js_keys = set(re.findall(r"^\s{4}(\w+): \{", js, re.MULTILINE))
    assert js_keys == set(SYMBOL_KEYS)


def test_table_sizes_and_cell_styles():
    """Row heights / column widths must match the table; cell styles keep only valid overrides."""
    el = clean([{"type": "table", "rows": 2, "cols": 2, "rowH": [30, "45.5"], "colW": [100, -1],
                 "cellStyle": [[{"size": 20, "color": "#ff0000", "bg": "url(x)", "align": "middle", "bold": True, "evil": 1}, None],
                               [{"align": "sideways", "italic": "yes"}, "junk"]]}])["elements"][0]
    assert el["rowH"] == [30.0, 45.5] and el["colW"] is None  # a negative width -> equal widths
    assert el["cellStyle"] == [[{"size": 20, "color": "#ff0000", "align": "middle", "bold": True}, None],
                               [{"italic": True}, None]]
    framed = clean([{"type": "table", "rows": 1, "cols": 1,
                      "cellStyle": [[{"borderWidth": 99, "borderColor": "#00ff00"}]]}])["elements"][0]
    assert framed["cellStyle"] == [[{"borderWidth": 20, "borderColor": "#00ff00"}]]
    plain = clean([{"type": "table", "rows": 2, "cols": 2, "rowH": [10], "cellStyle": [[{}, {"color": "bad"}]]}])["elements"][0]
    assert plain["rowH"] is None and plain["cellStyle"] is None


def test_table_cell_tags():
    """Cells can show a tag of the screen (with colour rules); unknown tags are unbound."""
    el = clean([{"type": "table", "rows": 2, "cols": 2, "cellTags": [
        [{"point": 1, "colorRules": [{"op": "gt", "value": 5, "color": "#ff0000"}]}, {"point": 99}],
        [None, {"point": "2"}]]}])["elements"][0]
    assert el["cellTags"][0][0]["point"] == 1 and el["cellTags"][0][0]["colorRules"][0]["value"] == 5.0
    assert el["cellTags"][0][1] is None and el["cellTags"][1][0] is None
    assert el["cellTags"][1][1] == {"point": 2, "colorRules": []}
    assert referenced_points({"elements": [el]}) == {1, 2}
    assert clean([{"type": "table", "cellTags": [[{"point": 99}]]}])["elements"][0]["cellTags"] is None


def test_remap_points_cells():
    """Tag ids of cells are remapped like the element's own tag (SVG import)."""
    from app.dashboards.layout import remap_points
    el = {"type": "table", "point": None, "cellTags": [[{"point": 5}, None], [{"point": 6}]]}
    out = remap_points(el, {5: 50}.get)
    assert out["cellTags"] == [[{"point": 50}, None], [None]] and el["cellTags"][0][0]["point"] == 5
