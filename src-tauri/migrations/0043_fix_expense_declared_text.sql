-- updateExpense used to bind JS booleans raw, storing `declared` as TEXT 'true'/'false' —
-- and 'false' read back as declared. Normalize those rows to 0/1.
UPDATE expenses SET declared = CASE declared WHEN 'true' THEN 1 ELSE 0 END
WHERE typeof(declared) = 'text';
