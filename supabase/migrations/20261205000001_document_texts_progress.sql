-- Reading long scanned PDFs in parts (src/lib/ocr/parts.ts, run.ts): progress is saved after every part, so a read
-- can stop when a background task runs out of time and the next task resumes where it stopped.
-- pages_total: pages in the document (set when reading starts); pages_done: pages read so far (text holds them).

alter table public.document_texts
  add column if not exists pages_total int,
  add column if not exists pages_done int not null default 0;
