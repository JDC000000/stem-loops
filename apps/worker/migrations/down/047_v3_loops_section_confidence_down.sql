-- 047_v3_loops_section_confidence_down.sql — drop loops.section_confidence (D16 phase A).
-- Run by hand only.
-- WARNING: discards every stored section score; labels themselves are untouched. Scores are
-- not recomputable afterwards (the worker measures them on audio it does not keep).
-- Deploy the web and worker that do NOT name the column FIRST: GET /api/jobs/:id selects it
-- and record_loops inserts it, so both fail with "column section_confidence does not exist"
-- until they are rolled back.
-- The runner never removes a _migrations row, so this file deletes 047's ledger row itself
-- (the 008 / 009 / 011 / 044 / 045 pattern); without it a re-apply of 047 would be skipped.

ALTER TABLE public.loops DROP COLUMN IF EXISTS section_confidence;
DELETE FROM public._migrations WHERE filename = '047_v3_loops_section_confidence.sql';
