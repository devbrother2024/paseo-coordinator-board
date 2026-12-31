# Specification

Status: retrospective draft; maintainer approval pending.

A read-only RPC returns names and bounded descriptions from optional conventional home skill directories, deduplicated by name. No file paths or skill bodies are returned. Exact, prefix, token prefix, substring and description matches are ranked in that order, case-insensitively, with at most eight results. A reference at the cursor is replaced without altering other text. Web arrows navigate, Tab/Enter select, Escape dismisses; modified send shortcuts remain separate. Missing directories yield an empty catalog. Selection is not execution; provider resolution is a separate capability and must be verified. Mobile pointer selection and live desktop cursor behavior require manual validation. No persistence or session permission changes.
