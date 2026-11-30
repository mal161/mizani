-- "Read text again" and the cron's dead-read cleanup decide whether a read is stale by the database clock, the
-- same clock that stamps claimed_at and updated_at (claim_document_text uses the same 5 minutes). An app server
-- clock running ahead would otherwise see a fresh claim as stale and let a second read start.
-- Both are server-only (service role); safe to re-run (create or replace).

-- Gives a document fresh attempts only when no read can be running: a failure that may pass (error not in
-- p_permanent), or a pending read whose claim, or (unclaimed) whose last change, is older than 5 minutes.
-- One UPDATE: concurrent callers re-check the WHERE clause after the row lock, so only one of them gets true.
create or replace function public.reread_document_text(p_document_id uuid, p_permanent text[])
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  changed int;
begin
  update document_texts
     set status = 'pending', attempts = 0, error = null, claimed_at = null
   where document_id = p_document_id
     and (
       (status = 'failed' and (error is null or not (error = any (coalesce(p_permanent, '{}')))))
       or (status = 'pending' and claimed_at < now() - interval '5 minutes')
       or (status = 'pending' and claimed_at is null and updated_at < now() - interval '5 minutes')
     );
  get diagnostics changed = row_count;
  return changed = 1;
end;
$$;

revoke execute on function public.reread_document_text(uuid, text[]) from public, anon, authenticated;

-- Marks reads that died on their last attempt (claim older than 5 minutes) as failed 'interrupted', so staff see
-- "Read text again". p_document_ids limits it to some documents (null: all). Returns how many were marked.
create or replace function public.mark_interrupted_document_texts(p_max_attempts int, p_document_ids uuid[] default null)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  changed int;
begin
  update document_texts
     set status = 'failed', error = 'interrupted', claimed_at = null
   where status = 'pending'
     and attempts >= p_max_attempts
     and claimed_at < now() - interval '5 minutes'
     and (p_document_ids is null or document_id = any (p_document_ids));
  get diagnostics changed = row_count;
  return changed;
end;
$$;

revoke execute on function public.mark_interrupted_document_texts(int, uuid[]) from public, anon, authenticated;
