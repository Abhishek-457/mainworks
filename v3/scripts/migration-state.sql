-- Compare a live installation to its isolated legacy restore with psql -XqAt.
-- Return keys and fingerprints only. No command text or credentials.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
WITH source AS (
 SELECT document AS w FROM work_items
)
SELECT jsonb_build_object(
 'key',w->>'key',
 'document',md5(w::text),
 'state',w->>'stage',
 'leased',coalesce(jsonb_typeof(w->'lease')='object',false),
 'identity',md5(jsonb_build_array(w->'id',w->'title',w->'goal')::text),
 'requirements',md5(jsonb_build_array(w->'policy',w->'dependencies',w->'criteria',w->'scenarioRequirements')::text),
 'assignment',md5(jsonb_build_array(w->'ready',w->'holdReason',w->'holdUntil',w->'blocker',w->'epoch',w->'lease')::text),
 'revision',md5(jsonb_build_array(w->'candidate'->'sha',w->'submission'->'sha')::text),
 'review',md5(jsonb_build_array(w->'lastRework',w->'reviewVerdicts',w->'productReview',w->'mergeAuthorization')::text)
) FROM source ORDER BY w->>'key';
COMMIT;
