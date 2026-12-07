#!/usr/bin/env python3
"""Per-Turn token usage summary from a Nimblings session database (read-only).

Columns:
  calls          model calls in the Turn
  input/cached   input tokens and provider-cached input tokens, 2nd call onwards
  cached%        cached / input
  low-hit calls  later calls that reused < 30% of their input
  tools-full     later calls whose tool definitions were fully served from cache
                 (from the Codex backend's per-field attribution; "-" when absent).
                 A low number here with stable tool definitions means the Turn's
                 requests were not routed to the host holding the cache.
"""
import json, sqlite3, sys

db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
rows = db.execute(
    "SELECT turn_id, call_ordinal, usage_json FROM model_calls ORDER BY turn_id, call_ordinal"
).fetchall()


def tools_fully_cached(usage):
    fields = ((usage.get("provider_usage") or {}).get("attribution") or {}).get("request_fields") or {}
    tools = fields.get("tools")
    if not tools or not tools.get("input_tokens"):
        return None
    return tools.get("cached_tokens") == tools.get("input_tokens")


turns = {}
for turn_id, ordinal, usage_json in rows:
    usage = json.loads(usage_json or "{}")
    turns.setdefault(turn_id, []).append(
        (
            ordinal,
            usage.get("input_tokens") or 0,
            usage.get("cached_input_tokens") or 0,
            usage.get("output_tokens") or 0,
            tools_fully_cached(usage),
        )
    )
print(f"{'turn':<40}{'calls':>6}{'input':>12}{'cached':>12}{'cached%':>9}{'low-hit calls':>15}{'tools-full':>12}")
total_in = total_cached = 0
for turn_id, calls in turns.items():
    if len(calls) < 2:
        continue
    later = calls[1:]  # the first call of a Turn has nothing earlier to reuse
    inp = sum(c[1] for c in later)
    cached = sum(c[2] for c in later)
    low = sum(1 for c in later if c[1] and c[2] / c[1] < 0.3)
    attributed = [c for c in later if c[4] is not None]
    tools_full = f"{sum(1 for c in attributed if c[4])}/{len(attributed)}" if attributed else "-"
    total_in += inp
    total_cached += cached
    pct = (cached / inp * 100) if inp else 0
    print(f"{turn_id[:38]:<40}{len(calls):>6}{inp:>12,}{cached:>12,}{pct:>8.1f}%{low:>15}{tools_full:>12}")
if total_in:
    print(f"\noverall (2nd call onwards): input {total_in:,} cached {total_cached:,} = {total_cached / total_in * 100:.1f}%")
