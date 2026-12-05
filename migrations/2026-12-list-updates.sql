-- 2026-12 list updates (also run automatically at server start by src/config/ensureDb.js)
-- Schedule Impact spelling: "Miletone (...)" -> "Milestone (...)"
UPDATE `insert_scores` SET `scheduleImpact` = REPLACE(`scheduleImpact`, 'Miletone (', 'Milestone (') WHERE `scheduleImpact` LIKE 'Miletone (%';
UPDATE `capsule_scores` SET `data` = REPLACE(`data`, '"Miletone (', '"Milestone (') WHERE `data` LIKE '%"Miletone (%';
